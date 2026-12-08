// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  aggregateAcross,
  aggregateRecords,
  checkFields,
  forbidden,
  checkOperators,
  savedFilterEnv,
  filterEnv,
  filterFields,
  hooksOf,
  isFigure,
  figureKeyWhere,
  isLinkedField,
  invalid,
  loadFields,
  hiddenKeys,
  KINDS,
  liveCount,
  liveCounts,
  notFound,
  placeCurrency,
  queryRecords,
  recordNames,
  recordValues,
  resolveKind,
  trashedAmong,
  rows,
  type AggregateGroup,
  type AggregateOptions,
  type Filter,
  type Place,
} from '@mados/record-core';
import { asNumber, microsOf, totalsByCurrency } from '@mados/shared/money';
import { dateOf, datesWithin, startOfDay, weekdayOf, type LocalDate } from '@mados/shared/local-time';
import { rightInWords, ToolError, type CallResult, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { buckets, bucketOf, isoSpan, previousOf, resolvePeriod, type Interval, type Span } from './period.ts';
import type { FactSource, FormulaSource, MetricDefinition, RecordSource, Registry } from './registry.ts';
import type { Compare, Figure, MetricResult, Period } from './schemas.ts';
import { canonicalJson, own } from '@mados/shared';
import { ROLLUP_MIN, TOTAL_DIM, dimOf, readRollups, rollupState, type Rollups } from './rollups.ts';
import { LATEST_SOURCES_SQL, PLACE_TOUCH_SOURCES_SQL, latestTouchSourceSql } from './touches.ts';
import { AD_BY, attributeSales, opportunitiesFromPayments, type PaymentOpportunities } from './ads.ts';

export const DEFAULT_ZONE = 'UTC';
export const DEFAULT_CURRENCY = 'USD';
const MICROS = 1_000_000;
export const CLIENT_BREAKDOWN = 'clientId';

export const WEEKDAY_BREAKDOWN = 'weekday';

export interface Ask {
  metric: string;
  period: Period;
  timeZone?: string | undefined;
  compare?: Compare | undefined;
  breakdowns?: readonly string[] | undefined;
  filter?: Filter | null | undefined;
  interval?: Interval | undefined;
  dateBy?: string | undefined;
  model?: 'first' | 'latest' | undefined;
  saved?: true | undefined;
  places: readonly Place[];
}

export interface Reader {
  db: ClientBase;
  visibility: RecordVisibility;
  visibilityIn(place: Place): Promise<RecordVisibility>;
  registry: Registry;
  now: number;
  paths?: { metric?: string; filter?: string; breakdowns?: string; period?: string };
  lookup?: (tool: string, input: Record<string, unknown>, place?: Place) => Promise<CallResult>;
  mayView(module: string, place: Place): Promise<boolean>;
  mayViewIn?(module: string, places: readonly Place[]): Promise<Set<string>>;
  visibilityAcross?(places: readonly Place[]): Promise<Map<string, RecordVisibility>>;
  seenWith?(visibility: RecordVisibility): ToolContext;
  rollups?: Pick<Rollups, 'want'>;
  onlyContact?: string;
}

async function checkRefs(reader: Reader, def: MetricDefinition, filter: Filter | null, path: string): Promise<void> {
  if (!filter || !def.refs || !reader.lookup) return;
  const conditions: { field: string; value: unknown }[] = [];
  const visit = (f: Filter) => {
    if ('all' in f) return f.all.forEach(visit);
    if ('any' in f) return f.any.forEach(visit);
    if (f.value !== undefined && f.value !== null) conditions.push({ field: f.field, value: f.value });
  };
  visit(filter);
  for (const c of conditions) {
    const ref = def.refs[c.field];
    if (!ref) continue;
    for (const v of Array.isArray(c.value) ? c.value : [c.value]) {
      const id = textOf(v);
      const result = await reader.lookup(ref.tool, ref.input(id));
      if (!result.ok && result.error.code === 'forbidden') continue;
      const held = result.ok && (ref.holds ? ref.holds(result.data, id) : true);
      if (!held) {
        if (!result.ok && !['not_found', 'unknown_tool', 'invalid_input'].includes(result.error.code)) throw new ToolError(result.error);
        throw invalid(path, `The ${ref.word} ${id} is not found in this Sub-account.`);
      }
    }
  }
}

export class BrokenFilter extends Error {
  readonly fields: string[];
  constructor(fields: string[]) {
    super(`The filter uses ${fields.map((f) => `"${f}"`).join(', ')}, which ${fields.length === 1 ? 'was' : 'were'} deleted.`);
    this.fields = fields;
  }
}

export class MissingMetric extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`The Metric ${key} does not exist in this Sub-account.`);
    this.key = key;
  }
}

export interface CustomRow {
  id: string;
  name: string;
  kind: 'count' | 'sum' | 'formula';
  over: string | null;
  field: string | null;
  filter: Filter | null;
  dateBy: string | null;
  formula: { op: 'ratio' | 'sum' | 'difference' | 'product'; metrics: [string, string] } | null;
  version: number;
  deletedAt: string | null;
}

export const CUSTOM_PREFIX = 'custom:';

export function customId(key: string): string | null {
  return key.startsWith(CUSTOM_PREFIX) ? key.slice(CUSTOM_PREFIX.length) : null;
}

export async function loadCustom(db: ClientBase, place: Place, id: string): Promise<CustomRow | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [row] = await rows<{
    id: string;
    name: string;
    kind: CustomRow['kind'];
    over: string | null;
    field: string | null;
    filter: Filter | null;
    date_by: string | null;
    formula: CustomRow['formula'];
    version: string;
    deleted_at: Date | null;
  }>(db, 'SELECT id, name, kind, over, field, filter, date_by, formula, version::text AS version, deleted_at FROM report_metrics WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    over: row.over,
    field: row.field,
    filter: row.filter,
    dateBy: row.date_by,
    formula: row.formula,
    version: Number(row.version),
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
  };
}

export function customFieldsUsed(row: CustomRow): string[] {
  return [...(row.field ? [row.field] : []), ...filterFields(row.filter)];
}

export async function hidesCustom(db: ClientBase, place: Place, row: CustomRow, visibility: RecordVisibility): Promise<boolean> {
  const used = customFieldsUsed(row);
  if (used.length === 0 || row.over === null) return false;
  const defs = await loadFields(db, place, row.over);
  const hidden = hiddenKeys(defs, visibility);
  return used.some((f) => hidden.has(f));
}

export function customDefinition(row: CustomRow): MetricDefinition {
  const key = `${CUSTOM_PREFIX}${row.id}`;
  const base = { key, name: row.name, module: 'reporting', exact: true, riseIsGood: true, filters: ['ownerId', 'tags'], dateBy: [row.dateBy ?? 'createdAt'] };
  if (row.kind === 'formula' && row.formula) {
    return { ...base, unit: 'ratio', breakdowns: [], source: { type: 'formula', op: row.formula.op, metrics: row.formula.metrics } };
  }
  const source: RecordSource = { type: 'records', kind: row.over ?? 'contact', customFields: true, ...(row.field ? { sum: row.field } : {}), ...(row.filter ? { filter: row.filter } : {}) };
  return { ...base, unit: row.kind === 'sum' ? 'count' : 'count', breakdowns: ['ownerId', 'tags'], source };
}

export async function resolveMetric(reader: Reader, place: Place, key: string, path = 'metric'): Promise<{ def: MetricDefinition; custom: CustomRow | null }> {
  const id = customId(key);
  if (id === null) {
    const def = reader.registry.get(key);
    if (!def) throw invalid(path, `There is no Metric "${key}". metrics.list lists those you may read.`);
    return { def, custom: null };
  }
  const row = await loadCustom(reader.db, place, id);
  if (!row || row.deletedAt !== null || (await hidesCustom(reader.db, place, row, await reader.visibilityIn(place)))) throw notFound();
  const def = customDefinition(row);
  if (row.kind === 'sum' && row.field && row.over) {
    const defs = await loadFields(reader.db, place, row.over);
    if (defs.find((d) => d.key === row.field)?.type === 'money') return { def: { ...def, unit: 'money' }, custom: row };
  }
  return { def, custom: row };
}

const MEASURED_TYPES: readonly string[] = ['number', 'money', 'calculated', 'date', 'datetime'];

export async function measuredBreakdowns(reader: Reader, place: Place, def: MetricDefinition, breakdowns: readonly string[]): Promise<Set<string>> {
  const measured = new Set<string>();
  const src = def.source;
  if (src.type !== 'records') return measured;
  const spec = KINDS[src.kind];
  const columns = [...(spec?.dateColumns ?? []), ...(spec?.timeColumns ?? []), ...(spec?.numberColumns ?? []), ...(spec?.moneyColumns ?? [])];
  let fields: Awaited<ReturnType<typeof loadFields>> | null = null;
  for (const b of breakdowns) {
    if (b === CLIENT_BREAKDOWN || own(src.latest, b) !== undefined || own(src.touchFields, b) !== undefined) continue;
    const read = own(src.aliases, b) ?? b;
    if (columns.includes(read) || own(spec?.figures, read)?.money === true) {
      measured.add(b);
      continue;
    }
    if (!src.customFields) continue;
    fields ??= await loadFields(reader.db, place, src.kind);
    const field = fields.find((f) => f.key === read);
    if (field !== undefined && MEASURED_TYPES.includes(field.type)) measured.add(b);
  }
  return measured;
}

interface Item {
  value: number;
  micros?: bigint;
  currency: string | null;
  keys: Record<string, string | null | string[]>;
  at: number;
  distinct?: string | null;
  hit?: boolean;
  day?: string | null;
}

type Mode = 'sum' | 'distinct' | 'ratio';

interface Exactness {
  exact: boolean;
}

function figureOf(items: readonly Item[], mode: Mode, money: boolean, fallbackCurrency: string, note: Exactness): Figure {
  if (mode === 'distinct') return { value: new Set(items.map((i) => i.distinct).filter((d) => d !== null && d !== undefined)).size, currency: null, byCurrency: [] };
  if (mode === 'ratio') {
    if (items.length === 0) return { value: null, currency: null, byCurrency: [] };
    return { value: items.filter((i) => i.hit).length / items.length, currency: null, byCurrency: [] };
  }
  if (!money) return { value: round(items.reduce((s, i) => s + i.value, 0)), currency: null, byCurrency: [] };
  const totals = totalsByCurrency(items.map((i) => ({ amountMicros: i.micros ?? microsOf(i.value), currency: i.currency ?? fallbackCurrency })));
  if (totals.length === 0) return { value: 0, currency: fallbackCurrency, byCurrency: [{ amountMicros: 0, currency: fallbackCurrency }] };
  const shown = totals.map((t) => ({ currency: t.currency, ...asNumber(t.amountMicros) }));
  if (shown.some((t) => !t.exact)) note.exact = false;
  const byCurrency = shown.filter((t) => t.exact).map((t) => ({ amountMicros: t.amountMicros, currency: t.currency }));
  const only = shown.length === 1 ? shown[0] : undefined;
  if (only) return { value: only.amountMicros, currency: only.currency, byCurrency };
  return { value: null, currency: null, byCurrency };
}

function textOf(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function expand(items: readonly Item[], names: readonly string[]): { key: Record<string, string | null>; item: Item }[] {
  let out: { key: Record<string, string | null>; item: Item }[] = items.map((item) => ({ key: {}, item }));
  for (const name of names) {
    const next: typeof out = [];
    for (const { key, item } of out) {
      const v = item.keys[name] ?? null;
      const values = Array.isArray(v) ? (v.length ? v : [null]) : [v];
      for (const value of values) next.push({ key: { ...key, [name]: value }, item });
    }
    out = next;
  }
  return out;
}

interface Plan {
  def: MetricDefinition;
  series: boolean;
  breakdowns: string[];
  filter: Filter | null;
  dateBy: string;
  reads: Record<string, string>;
  saved: boolean;
}

function plan(def: MetricDefinition, ask: Ask, paths: NonNullable<Reader['paths']>): Plan {
  const dateBy = ask.dateBy ?? def.dateBy[0] ?? 'createdAt';
  if (!def.dateBy.includes(dateBy)) throw invalid('dateBy', `${def.name} counts by ${def.dateBy.join(' or ')}, not "${dateBy}".`);
  const reads: Record<string, string> = {};
  for (const b of ask.breakdowns ?? []) {
    reads[b] = b === 'source' && def.sourceModel ? (ask.model === 'latest' ? def.sourceModel.latest : def.sourceModel.first) : b;
  }
  void paths;
  return { def, series: ask.interval !== undefined, breakdowns: [...(ask.breakdowns ?? [])], filter: ask.filter ?? null, dateBy, reads, saved: ask.saved === true };
}

function allowedList(names: readonly string[]): string {
  return names.length ? names.join(', ') : 'none';
}

function checkValues(def: MetricDefinition, filter: Filter | null, path: string): void {
  if (!filter || !def.values) return;
  const visit = (f: Filter) => {
    if ('all' in f) return f.all.forEach(visit);
    if ('any' in f) return f.any.forEach(visit);
    const allowed = def.values?.[f.field];
    if (!allowed || f.value === undefined || f.value === null) return;
    for (const v of Array.isArray(f.value) ? f.value : [f.value]) {
      if (!allowed.includes(String(v))) throw invalid(path, `The ${f.field} "${String(v)}" is not found in ${def.name}: it is one of ${allowed.join(', ')}.`);
    }
  };
  visit(filter);
}

const memos = new WeakMap<Reader, Map<string, Promise<unknown>>>();

function once<T>(reader: Reader, key: string, read: () => Promise<T>): Promise<T> {
  let mine = memos.get(reader);
  if (!mine) {
    mine = new Map<string, Promise<unknown>>();
    memos.set(reader, mine);
  }
  const held = mine.get(key);
  if (held) return held as Promise<T>;
  const found = read();
  mine.set(key, found);
  found.catch(() => mine?.delete(key));
  return found;
}

function currencyHere(reader: Reader, places: readonly Place[]): Promise<string> {
  const [only, ...more] = places;
  if (!only || more.length > 0) return Promise.resolve(DEFAULT_CURRENCY);
  return once(reader, `currency|${only.subAccountId}`, () => placeCurrency(reader.db, only));
}

function envOf(reader: Reader, place: Place, kind: string, visibility: RecordVisibility, linked: boolean): Promise<Awaited<ReturnType<typeof filterEnv>>> {
  return once(reader, `env|${place.subAccountId}|${kind}|${linked ? 'linked' : 'own'}`, () => filterEnv(reader.db, place, kind, seenAs(reader, visibility), { linked }));
}

function seenAs(reader: Reader, visibility: RecordVisibility): RecordVisibility | ToolContext {
  return reader.seenWith ? reader.seenWith(visibility) : visibility;
}

async function recordPlan(
  reader: Reader,
  place: Place,
  src: RecordSource,
  p: Plan,
  paths: NonNullable<Reader['paths']>,
  keysPrefilter?: Filter | null,
  part?: Part,
  figureKey?: Readonly<Record<string, string | null>>,
): Promise<{ env: Awaited<ReturnType<typeof filterEnv>>; visibility: RecordVisibility; filter: Filter | null; where: WhereSql | undefined; touches: TouchCondition[] }> {
  const visibility = await reader.visibilityIn(place);
  const touches: TouchCondition[] = [];
  const rewriteInto =
    (into: TouchCondition[] | null, as: Part | undefined) =>
    (f: Filter, top = true): Filter => {
      if ('all' in f) return { all: f.all.map((g) => rewriteInto(into, as)(g, top)) };
      if ('any' in f) return { any: f.any.map((g) => rewriteInto(into, as)(g, false)) };
      const first = src.latest?.[f.field];
      if (first !== undefined) {
        const at = paths.filter ?? 'filter';
        if (!top) throw invalid(at, `"${f.field}" can be combined with other conditions only when they must all hold (all), not any.`);
        if (!['is', 'is_not', 'empty', 'not_empty'].includes(f.op)) throw invalid(at, `Filters on "${f.field}" use is, is_not, empty or not_empty, not "${f.op}".`);
        if (as === 'later') {
          into?.push({ dim: f.field, op: f.op, value: f.value, kind: 'latest' });
          return { all: [] };
        }
        return { ...f, field: first };
      }
      const dim = src.touchFields?.[f.field];
      if (dim !== undefined) {
        const at = paths.filter ?? 'filter';
        if (!top) throw invalid(at, `"${f.field}" can be combined with other conditions only when they must all hold (all), not any.`);
        if (!['is', 'is_not', 'empty', 'not_empty'].includes(f.op)) throw invalid(at, `Filters on "${f.field}" use is, is_not, empty or not_empty, not "${f.op}".`);
        into?.push({ dim, op: f.op, value: f.value });
        return { all: [] };
      }
      if (src.empty?.includes(f.field)) {
        if (f.op === 'empty' || f.op === 'is_not') return { all: [] };
        return { field: 'createdAt', op: 'empty' };
      }
      const alias = src.aliases?.[f.field];
      return alias ? { ...f, field: alias } : f;
    };
  const rewrite = rewriteInto(null, 'first');
  const parts: Filter[] = [];
  if (src.filter) parts.push(src.filter as Filter);
  if (p.filter) parts.push(rewriteInto(touches, part)(p.filter));
  if (keysPrefilter) parts.push(rewriteInto(touches, part)(keysPrefilter));
  const latestName = Object.keys(src.latest ?? {})[0];
  if (part !== undefined && latestName !== undefined) touches.push({ dim: latestName, op: part === 'later' ? 'not_empty' : 'empty', value: null, kind: 'latest' });
  const filter: Filter | null = parts.length === 0 ? null : parts.length === 1 ? (parts[0] ?? null) : { all: parts };
  const env = await envOf(reader, place, src.kind, visibility, filterFields(filter).some(isLinkedField));
  if (src.sum !== undefined && env.hidden.has(src.sum)) throw forbidden(`Your Role hides the ${src.sum} field of ${env.spec.words}, which ${p.def.name} adds up.`);
  const live = env.defs.filter((d) => d.deletedAt === null && !env.hidden.has(d.key));
  const allowed = [...p.def.breakdowns, ...(src.customFields ? live.map((d) => d.key) : []), CLIENT_BREAKDOWN];
  for (const b of p.breakdowns) {
    const first = src.latest?.[p.reads[b] ?? b];
    if (!allowed.includes(b) || env.hidden.has(b) || (first !== undefined && env.hidden.has(first))) {
      throw invalid(paths.breakdowns ?? 'breakdowns', `${p.def.name} cannot be broken down by "${b}". It allows: ${allowedList(allowed)}.`);
    }
  }
  if (p.filter) {
    const asked = rewrite(p.filter);
    const askedEnv = p.saved ? savedFilterEnv(env) : env;
    const broken = checkFields(askedEnv, asked, [], [], paths.filter ?? 'filter');
    if (broken.length) throw new BrokenFilter(broken);
    checkOperators(askedEnv, asked, paths.filter ?? 'filter');
  }
  if (src.filter) {
    const broken = checkFields(savedFilterEnv(env), src.filter as Filter, [], []);
    if (broken.length) throw new BrokenFilter(broken);
  }
  const figured = figureKey === undefined ? undefined : figureKeyWhere(env, figureKey, paths.breakdowns ?? 'key');
  const touched = touchWhere(touches);
  const where: WhereSql | undefined = figured && touched ? (param) => `${touched(param)} AND ${figured(param)}` : (figured ?? touched);
  return { env, visibility, filter, where, touches };
}

type Part = 'first' | 'later';

function partsOf(src: RecordSource, p: Plan, keysPrefilter?: Filter | null): readonly (Part | undefined)[] {
  if (!src.latest) return [undefined];
  const names = [...p.breakdowns.map((b) => p.reads[b] ?? b), ...filterFields(p.filter), ...filterFields(keysPrefilter ?? null)];
  return names.some((n) => src.latest?.[n] !== undefined) ? ['first', 'later'] : [undefined];
}

function touchDimOf(src: RecordSource, p: Plan, b: string, part?: Part): { dim: string; kind: 'made' | 'latest' } | null {
  const read = p.reads[b] ?? b;
  if (src.latest?.[read] !== undefined) return part === 'later' ? { dim: read, kind: 'latest' } : null;
  const dim = src.touchFields?.[src.aliases?.[read] ?? read];
  return dim === undefined ? null : { dim, kind: 'made' };
}

async function touchTuples(db: ClientBase, place: Place, dims: readonly { dim: string; kind: 'made' | 'latest' }[]): Promise<Record<string, string | null>[]> {
  const made = dims.filter((d) => d.kind === 'made').map((d) => d.dim);
  let sets: Record<string, string | null>[] = [{}];
  if (made.length > 0) {
    const found = await rows<{ d: Record<string, unknown> | null }>(
      db,
      `SELECT DISTINCT (SELECT jsonb_object_agg(k, dims ->> k) FROM unnest($3::text[]) k) AS d FROM metric_facts
        WHERE sub_account_id = $1 AND account_id = $2 AND metric = 'form-submission' AND NOT deleted AND (dims ->> 'made') = 'true'`,
      [place.subAccountId, place.accountId, made],
    );
    const none = Object.fromEntries(made.map((d) => [d, null]));
    const tuples = found.map((r) => Object.fromEntries(made.map((d) => [d, typeof r.d?.[d] === 'string' ? (r.d[d]) : null])));
    sets = [...tuples.filter((t) => Object.values(t).some((v) => v !== null)), none];
  }
  for (const { dim } of dims.filter((d) => d.kind === 'latest')) {
    const sources = (await rows<{ source: string | null }>(db, PLACE_TOUCH_SOURCES_SQL, [place.subAccountId, place.accountId])).flatMap((r) => (r.source === null ? [] : [r.source]));
    sets = sets.flatMap((set) => sources.map((source) => ({ ...set, [dim]: source })));
  }
  return sets;
}

type WhereSql = (param: (value: unknown) => string) => string;

interface TouchCondition {
  dim: string;
  op: string;
  value: unknown;
  kind?: 'latest';
}

function touchWhere(touches: readonly TouchCondition[]): WhereSql | undefined {
  if (touches.length === 0) return undefined;
  const latest = latestTouchSourceSql({ sub: 'r.sub_account_id', account: 'r.account_id', id: 'r.id', createdAt: 'r.created_at' });
  return (param) =>
    touches
      .map((t) => {
        const values = (Array.isArray(t.value) ? t.value : [t.value]).filter((v) => v !== null && v !== undefined).map(textOf);
        if (t.kind === 'latest') {
          if (t.op === 'is') return `coalesce(${latest} = ANY (${param(values)}::text[]), false)`;
          if (t.op === 'is_not') return `NOT coalesce(${latest} = ANY (${param(values)}::text[]), false)`;
          if (t.op === 'empty') return `${latest} IS NULL`;
          return `${latest} IS NOT NULL`;
        }
        const made = (cond: string) =>
          `EXISTS (SELECT 1 FROM metric_facts f WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.metric = 'form-submission' AND f.contact_id = r.id AND NOT f.deleted AND (f.dims ->> 'made') = 'true' AND ${cond})`;
        const dim = `(f.dims ->> ${param(t.dim)})`;
        if (t.op === 'is') return made(`${dim} = ANY (${param(values)}::text[])`);
        if (t.op === 'is_not') return `NOT ${made(`${dim} = ANY (${param(values)}::text[])`)}`;
        if (t.op === 'empty') return `NOT ${made(`${dim} IS NOT NULL`)}`;
        return made(`${dim} IS NOT NULL`);
      })
      .join(' AND ');
}

function breakdownField(src: RecordSource, p: Plan, b: string, part?: Part): string | null {
  const read = p.reads[b] ?? b;
  const first = src.latest?.[read];
  if (first !== undefined) return part === 'later' ? null : first;
  const field = src.aliases?.[read] ?? read;
  return src.empty?.includes(field) || src.touchFields?.[field] !== undefined || b === CLIENT_BREAKDOWN ? null : field;
}

async function recordFigures(
  reader: Reader,
  places: readonly Place[],
  src: RecordSource,
  p: Plan,
  span: Span,
  zone: string,
  interval: Interval | undefined,
  paths: NonNullable<Reader['paths']>,
): Promise<{ total: Item[]; rows: Item[] }> {
  const total: Item[] = [];
  const rows: Item[] = [];
  const fieldsOf = (part?: Part) => p.breakdowns.map((b) => breakdownField(src, p, b, part));
  const readOf = (part?: Part) => fieldsOf(part).filter((f): f is string => f !== null);
  const keysOf = (place: Place, values: readonly (string | null)[], part?: Part): Item['keys'] => {
    const fields = fieldsOf(part);
    const keys: Item['keys'] = {};
    let next = 0;
    p.breakdowns.forEach((b, i) => {
      if (b === CLIENT_BREAKDOWN) keys[b] = place.subAccountId;
      else if (fields[i] === null) keys[b] = null;
      else keys[b] = values[next++] ?? null;
    });
    return keys;
  };
  const itemOf = (group: AggregateGroup, keys: Item['keys'], money: string | null): Item => {
    if (src.sum === undefined) return { value: group.count, currency: null, keys, at: 0, day: group.day };
    if (money !== null) {
      const micros = microsOf(group.sum ?? '0');
      return { value: Number(micros), micros, currency: money, keys, at: 0, day: group.day };
    }
    return { value: Number(group.sum ?? 0) || 0, currency: null, keys, at: 0, day: group.day };
  };
  const together = await countedTogether(reader, places, src, p, span, zone, interval);
  for (const place of places) {
    const counted = together?.get(place.subAccountId);
    if (counted) {
      for (const group of counted.whole) if (group.count > 0) total.push(itemOf(group, {}, null));
      if (p.breakdowns.length > 0) rows.push(itemOf(counted.grouped, keysOf(place, []), null));
      continue;
    }
    for (const part of partsOf(src, p)) {
      const read = readOf(part);
      const { env, visibility, filter, where, touches } = await recordPlan(reader, place, src, p, paths, undefined, part);
      const micros = src.sum !== undefined && ((env.spec.moneyColumns ?? []).includes(src.sum) || own(env.spec.figures, src.sum)?.money === true);
      const money = src.sum !== undefined && (micros || env.defs.find((d) => d.key === src.sum)?.type === 'money') ? await currencyHere(reader, [place]) : null;
      const touchDims = p.breakdowns.map((b) => touchDimOf(src, p, b, part));
      const byTouch = touchDims.some((d) => d !== null);
      let ranges: Span[] = [span];
      const dims = where === undefined && !byTouch ? await rollupDims(reader, place, src, env, visibility, filter, read) : null;
      if (dims !== null) {
        const state = await once(reader, `rollups|${place.subAccountId}|${src.kind}|${zone}`, () => rollupState(reader.db, place, src.kind, zone));
        const { read: served, missing } = await readRollups(reader.db, state, place, src.kind, zone, dims, span, reader.now);
        if (missing) reader.rollups?.want({ place, kind: src.kind, zone, dims });
        const whole = served.counts.get(TOTAL_DIM) ?? [];
        for (const c of whole) total.push({ value: c.n, currency: null, keys: {}, at: 0, day: c.day });
        if (p.breakdowns.length > 0) {
          const by = read.length === 0 ? whole : (served.counts.get(dims[1] ?? TOTAL_DIM) ?? []);
          for (const c of by) rows.push({ value: c.n, currency: null, keys: keysOf(place, read.length === 0 ? [] : [c.value], part), at: 0 });
        }
        ranges = served.rest;
      }
      for (const range of ranges) {
        const ask: AggregateOptions = { filter, createdFrom: new Date(range.from).toISOString(), createdTo: new Date(range.to).toISOString(), path: paths.filter ?? 'filter', ...(where === undefined ? {} : { where }) };
        if (src.sum !== undefined) Object.assign(ask, { sum: src.sum, sumPath: 'field' }, money !== null && !micros ? { sumScale: 6 } : {});
        const whole = await aggregateRecords(reader.db, env, visibility, interval ? { ...ask, dayIn: zone } : ask);
        if (whole.broken.length) throw new BrokenFilter(whole.broken);
        for (const group of whole.groups) if (group.count > 0) total.push(itemOf(group, {}, money));
        if (p.breakdowns.length === 0) continue;
        if (!byTouch) {
          const grouped = await aggregateRecords(reader.db, env, visibility, { ...ask, groupBy: read, groupPath: paths.breakdowns ?? 'breakdowns' });
          for (const group of grouped.groups) rows.push(itemOf(group, keysOf(place, group.keys, part), money));
          continue;
        }
        const asked = touchDims.filter((d): d is NonNullable<typeof d> => d !== null);
        const latestDims = new Set(asked.filter((d) => d.kind === 'latest').map((d) => d.dim));
        for (const tuple of await touchTuples(reader.db, place, asked.filter((d, i) => asked.findIndex((e) => e.dim === d.dim) === i))) {
          const these: TouchCondition[] = Object.entries(tuple).map(([dim, v]) => ({
            dim,
            op: v === null ? 'empty' : 'is',
            value: v,
            ...(latestDims.has(dim) ? { kind: 'latest' as const } : {}),
          }));
          const grouped = await aggregateRecords(reader.db, env, visibility, { ...ask, where: touchWhere([...touches, ...these]) as WhereSql, groupBy: read, groupPath: paths.breakdowns ?? 'breakdowns' });
          for (const group of grouped.groups) {
            if (latestDims.size > 0 && group.count === 0) continue;
            const keys = keysOf(place, group.keys, part);
            p.breakdowns.forEach((b, i) => {
              const dim = touchDims[i];
              if (dim) keys[b] = tuple[dim.dim] ?? null;
            });
            rows.push(itemOf(group, keys, money));
          }
        }
      }
    }
  }
  return { total, rows };
}

async function countedTogether(
  reader: Reader,
  places: readonly Place[],
  src: RecordSource,
  p: Plan,
  span: Span,
  zone: string,
  interval: Interval | undefined,
): Promise<Map<string, { whole: AggregateGroup[]; grouped: AggregateGroup }> | null> {
  const first = places[0];
  const spec = KINDS[src.kind];
  if (!first || places.length < 2 || !spec || src.filter || p.filter || src.sum !== undefined || p.breakdowns.some((b) => b !== CLIENT_BREAKDOWN)) return null;
  if (hooksOf(src.kind)?.query !== undefined) return null;
  const seen = await visibilities(reader, places);
  let eligible = places.filter((place) => {
    const visibility = seen.get(place.subAccountId);
    return visibility !== undefined && seesEvery(visibility, spec.module) && place.accountId === first.accountId;
  });
  if (reader.rollups && eligible.length > 0) {
    const live = await liveCounts(reader.db, first.accountId, eligible.map((place) => place.subAccountId), src.kind);
    eligible = eligible.filter((place) => (live.get(place.subAccountId) ?? 0) < ROLLUP_MIN);
  }
  if (eligible.length < 2) return null;
  const head = eligible[0] as Place;
  const { sight, ...env } = await envOf(reader, head, src.kind, seen.get(head.subAccountId) ?? reader.visibility, false);
  if (sight?.where !== undefined || sight?.owned !== undefined || sight?.none === true) return null;
  const counted = new Map<string, RecordVisibility>();
  for (const place of eligible) {
    const visibility = seen.get(place.subAccountId);
    if (visibility) counted.set(place.subAccountId, visibility);
  }
  const ids = [...counted.keys()];
  const ask = { createdFrom: new Date(span.from).toISOString(), createdTo: new Date(span.to).toISOString() };
  const whole = await aggregateAcross(reader.db, env, counted, interval ? { ...ask, dayIn: zone } : ask);
  const grouped = p.breakdowns.length > 0 ? await aggregateAcross(reader.db, env, counted, ask) : [];
  const out = new Map<string, { whole: AggregateGroup[]; grouped: AggregateGroup }>();
  for (const id of ids) out.set(id, { whole: [], grouped: { keys: [], day: null, count: 0, sum: null } });
  for (const group of whole) out.get(group.subAccountId ?? '')?.whole.push(group);
  for (const group of grouped) {
    const at = out.get(group.subAccountId ?? '');
    if (at) at.grouped = group;
  }
  return out;
}

async function rollupDims(
  reader: Reader,
  place: Place,
  src: RecordSource,
  env: Awaited<ReturnType<typeof filterEnv>>,
  visibility: RecordVisibility,
  filter: Filter | null,
  read: readonly string[],
): Promise<string[] | null> {
  if (!reader.rollups || src.sum !== undefined || filter !== null || read.length > 1) return null;
  if (visibility.onlyAssigned || (visibility.recordIds?.length ?? 0) > 0 || visibility.modulesOff?.includes(env.spec.module) || env.sight?.where || env.sight?.none) return null;
  const dims = [TOTAL_DIM];
  for (const field of read) {
    const dim = dimOf(env, field);
    if (dim === null) return null;
    dims.push(dim);
  }
  if ((await once(reader, `live|${place.subAccountId}|${src.kind}`, () => liveCount(reader.db, place, src.kind))) < ROLLUP_MIN) return null;
  return dims;
}

async function latestSources(db: ClientBase, place: Place, ids: readonly string[], created: ReadonlyMap<string, unknown>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const known = ids.filter((id) => created.get(id) !== null && created.get(id) !== undefined);
  if (known.length === 0) return out;
  const found = await rows<{ id: string; source: string | null }>(db, LATEST_SOURCES_SQL, [place.subAccountId, place.accountId, known, known.map((id) => new Date(String(created.get(id))))]);
  for (const r of found) if (r.source !== null) out.set(r.id, r.source);
  return out;
}

async function recordItems(
  reader: Reader,
  place: Place,
  src: RecordSource,
  p: Plan,
  span: Span,
  paths: NonNullable<Reader['paths']>,
  keysPrefilter?: Filter | null,
  figureKey?: Readonly<Record<string, string | null>>,
): Promise<{ items: Item[]; ids: string[] }> {
  const { db } = reader;
  const ids: string[] = [];
  let env: Awaited<ReturnType<typeof filterEnv>> | null = null;
  for (const part of partsOf(src, p, keysPrefilter)) {
    const planned = await recordPlan(reader, place, src, p, paths, keysPrefilter, part, figureKey);
    env = planned.env;
    const found = await queryRecords(db, planned.env, planned.visibility, {
      filter: planned.filter,
      createdFrom: new Date(span.from).toISOString(),
      createdTo: new Date(span.to).toISOString(),
      path: paths.filter ?? 'filter',
      ...(planned.where === undefined ? {} : { where: planned.where }),
    });
    if (found.broken.length) throw new BrokenFilter(found.broken);
    for (const id of found.ids) ids.push(id);
  }
  if (env === null) return { items: [], ids: [] };
  const created = await recordValues(db, env, ids, 'createdAt');
  const fieldValues: Record<string, Map<string, unknown>> = {};
  for (const b of p.breakdowns) {
    const read = p.reads[b] ?? b;
    const first = src.latest?.[read];
    if (first !== undefined) {
      const values = await recordValues(db, env, ids, first, paths.breakdowns ?? 'breakdowns');
      for (const [id, source] of await latestSources(db, place, ids, created)) values.set(id, source);
      fieldValues[b] = values;
      continue;
    }
    const field = breakdownField(src, p, b);
    if (field === null) continue;
    fieldValues[b] = await recordValues(db, env, ids, field, paths.breakdowns ?? 'breakdowns');
  }
  let sums: Map<string, unknown> | null = null;
  let money = false;
  let currency: string | null = null;
  if (src.sum) {
    sums = await recordValues(db, env, ids, src.sum, 'field');
    money = env.defs.find((d) => d.key === src.sum)?.type === 'money';
    if (money) currency = await currencyHere(reader, [place]);
  }
  const items = ids.map((id): Item => {
    const keys: Item['keys'] = {};
    for (const b of p.breakdowns) {
      const v = b === CLIENT_BREAKDOWN ? place.subAccountId : (fieldValues[b]?.get(id) ?? null);
      keys[b] = Array.isArray(v) ? v.map(textOf) : v === null ? null : textOf(v);
    }
    const raw = sums ? sums.get(id) : 1;
    const n = typeof raw === 'number' ? raw : raw === null || raw === undefined ? 0 : Number(raw) || 0;
    const micros = money ? BigInt(Math.round(n * MICROS)) : undefined;
    return { value: money ? n * MICROS : n, ...(micros === undefined ? {} : { micros }), currency, keys, at: Date.parse(String(created.get(id))), distinct: id };
  });
  return { items, ids };
}

interface FactRow {
  id: string;
  at: Date | null;
  on_date: LocalDate | null;
  at_other: Date | null;
  value: string;
  currency: string | null;
  contact_id: string | null;
  dims: Record<string, unknown>;
}

function factMatches(dims: Record<string, unknown>, f: Filter): boolean {
  if ('all' in f) return f.all.every((g) => factMatches(dims, g));
  if ('any' in f) return f.any.some((g) => factMatches(dims, g));
  const v = dims[f.field];
  const has = v !== null && v !== undefined && v !== '';
  const wanted = Array.isArray(f.value) ? f.value.map(String) : [String(f.value)];
  switch (f.op) {
    case 'empty':
      return !has;
    case 'not_empty':
      return has;
    case 'is':
      return has && wanted.includes(textOf(v));
    case 'is_not':
      return !has || !wanted.includes(textOf(v));
    default:
      return false;
  }
}

function checkFactFilter(def: MetricDefinition, filter: Filter | null, path: string): void {
  if (!filter) return;
  const visit = (f: Filter, at: string) => {
    if ('all' in f) return f.all.forEach((g, i) => visit(g, `${at}.all.${i}`));
    if ('any' in f) return f.any.forEach((g, i) => visit(g, `${at}.any.${i}`));
    if (!def.filters.includes(f.field)) throw invalid(`${at}.field`, `${def.name} cannot be filtered by "${f.field}". It allows: ${allowedList(def.filters)}.`);
    if (!['is', 'is_not', 'empty', 'not_empty'].includes(f.op)) throw invalid(`${at}.op`, `Filters on ${def.name} use is, is_not, empty or not_empty, not "${f.op}".`);
  };
  visit(filter, path);
  checkValues(def, filter, path);
}

async function fillFromContacts(
  reader: Reader,
  places: readonly Place[],
  found: (FactRow & { sub_account_id: string })[],
  fields: Readonly<Record<string, string>>,
  latest: Readonly<Record<string, string>> = {},
): Promise<void> {
  const missing = (r: FactRow, dim: string) => r.dims[dim] === null || r.dims[dim] === undefined || r.dims[dim] === '';
  const dims = [...Object.keys(fields), ...Object.keys(latest)];
  for (const place of places) {
    const here = found.filter((r) => r.sub_account_id === place.subAccountId && r.contact_id !== null && dims.some((dim) => missing(r, dim)));
    if (!here.length) continue;
    const env = await envOf(reader, place, 'contact', await reader.visibilityIn(place), false);
    const ids = [...new Set(here.map((r) => r.contact_id as string))];
    const values = new Map<string, Map<string, unknown>>();
    for (const field of new Set([...Object.values(fields), ...Object.values(latest)])) {
      if (!env.hidden.has(field)) values.set(field, await recordValues(reader.db, env, ids, field));
    }
    const sources = Object.keys(latest).length > 0 ? await latestSources(reader.db, place, ids, await recordValues(reader.db, env, ids, 'createdAt')) : new Map<string, string>();
    for (const r of here) {
      const next = { ...r.dims };
      const id = r.contact_id as string;
      for (const [dim, field] of Object.entries(fields)) {
        const v = values.get(field)?.get(id);
        if (missing(r, dim) && v !== null && v !== undefined) next[dim] = v;
      }
      for (const [dim, field] of Object.entries(latest)) {
        if (!missing(r, dim) || !values.has(field)) continue;
        const v = sources.get(id) ?? values.get(field)?.get(id);
        if (v !== null && v !== undefined) next[dim] = v;
      }
      r.dims = next;
    }
  }
}

const askedOpportunities = new WeakMap<Reader, Map<string, string | null>>();

function paymentOpportunities(reader: Reader, place: Place): PaymentOpportunities | undefined {
  const lookup = reader.lookup;
  if (!lookup) return undefined;
  const asked = opportunitiesFromPayments((tool, input) => lookup(tool, input, place));
  return async (payments) => {
    const kept = askedOpportunities.get(reader) ?? new Map<string, string | null>();
    askedOpportunities.set(reader, kept);
    const key = (id: string) => `${place.subAccountId}:${id}`;
    const left = payments.filter((p) => !kept.has(key(p.id)));
    if (left.length > 0) {
      const answered = await asked(left);
      for (const p of left) if (answered.has(p.id)) kept.set(key(p.id), answered.get(p.id) ?? null);
    }
    const out = new Map<string, string | null>();
    for (const p of payments) if (kept.has(key(p.id))) out.set(p.id, kept.get(key(p.id)) ?? null);
    return out;
  };
}

async function fillFromAds(reader: Reader, places: readonly Place[], found: (FactRow & { sub_account_id: string })[], src: FactSource, sourceDim: string): Promise<void> {
  for (const place of places) {
    const here = found.filter((r) => r.sub_account_id === place.subAccountId);
    if (!here.length) continue;
    const visibility = await reader.visibilityIn(place);
    const ids = [...new Set(here.map((r) => r.contact_id).filter((c): c is string => c !== null))];
    const env = ids.length ? await envOf(reader, place, 'contact', visibility, false) : undefined;
    const created = env ? await recordValues(reader.db, env, ids, 'createdAt') : new Map<string, unknown>();
    let own = new Map<string, unknown>();
    if (src.record) {
      const kind = await envOf(reader, place, src.record.kind, visibility, false);
      if (!kind.hidden.has('source')) own = await recordValues(reader.db, kind, here.map((r) => r.id), 'source');
    }
    const sourceOf = (f: { id: string; dims: Record<string, unknown> }) => {
      const mine = own.get(f.id);
      return typeof mine === 'string' && mine.trim() !== '' ? mine : f.dims[sourceDim];
    };
    await attributeSales(reader.db, place, here, sourceOf, created, src.fact === 'payment' ? paymentOpportunities(reader, place) : undefined);
  }
}

async function factRecordsSeen(
  reader: Reader,
  place: Place,
  def: MetricDefinition,
  record: NonNullable<FactSource['record']>,
  visibility: RecordVisibility,
  ids: readonly string[],
  asked: { breakdowns: readonly string[]; filter: Filter | null; paths: NonNullable<Reader['paths']> },
): Promise<Set<string> | 'all'> {
  if (ids.length === 0 && visibility.hiddenFields.length === 0) return new Set();
  const env = await envOf(reader, place, record.kind, visibility, false);
  if (record.sum !== undefined && env.hidden.has(record.sum)) throw forbidden(`Your Role hides the ${record.sum} field of ${env.spec.words}, which ${def.name} adds up.`);
  const hidden = (record.fields ?? []).filter((f) => env.hidden.has(f));
  if (hidden.length) {
    const allowedBreakdowns = def.breakdowns.filter((b) => !hidden.includes(b));
    for (const b of asked.breakdowns) {
      if (hidden.includes(b)) throw invalid(asked.paths.breakdowns ?? 'breakdowns', `${def.name} cannot be broken down by "${b}". It allows: ${allowedList([...allowedBreakdowns, CLIENT_BREAKDOWN])}.`);
    }
    const named = filterFields(asked.filter).find((f) => hidden.includes(f));
    if (named !== undefined) throw invalid(asked.paths.filter ?? 'filter', `${def.name} cannot be filtered by "${named}". It allows: ${allowedList(def.filters.filter((f) => !hidden.includes(f)))}.`);
  }
  const narrows = visibility.onlyAssigned || (visibility.recordIds?.length ?? 0) > 0 || env.sight?.where !== undefined || env.sight?.none === true;
  if (ids.length === 0) return narrows ? new Set() : 'all';
  if (!narrows) {
    const trashed = await trashedAmong(reader.db, place, ids);
    return trashed.size === 0 ? 'all' : new Set(ids.filter((id) => !trashed.has(id)));
  }
  return new Set((await queryRecords(reader.db, env, visibility, { ids: [...new Set(ids)] })).ids);
}

async function factItems(
  reader: Reader,
  places: readonly Place[],
  src: FactSource,
  p: Plan,
  span: Span,
  zone: string,
  paths: NonNullable<Reader['paths']>,
  purpose: 'figure' | 'records',
  keysPrefilter?: Filter | null,
): Promise<{ items: Item[]; contactIds: string[]; records: { id: string; subAccountId: string }[] }> {
  const { db } = reader;
  for (const b of p.breakdowns) {
    if (!p.def.breakdowns.includes(b) && b !== CLIENT_BREAKDOWN) {
      throw invalid(paths.breakdowns ?? 'breakdowns', `${p.def.name} cannot be broken down by "${b}". It allows: ${allowedList([...p.def.breakdowns, CLIENT_BREAKDOWN])}.`);
    }
  }
  checkFactFilter(p.def, p.filter, paths.filter ?? 'filter');
  await checkRefs(reader, p.def, p.filter, paths.filter ?? 'filter');
  const other = p.def.dateBy.indexOf(p.dateBy) === 1;
  const column = other ? 'at_other' : 'at';
  const dates = datesWithin(span.from, span.to, zone);
  const dimensions = [...p.breakdowns.map((b) => p.reads[b] ?? b), ...filterFields(p.filter), ...filterFields(keysPrefilter ?? null)];
  const byWeekday = p.def.breakdowns.includes(WEEKDAY_BREAKDOWN) && dimensions.includes(WEEKDAY_BREAKDOWN);
  const found = await rows<FactRow & { sub_account_id: string; local_day: LocalDate | null }>(
    db,
    `SELECT sub_account_id, id, at, on_date::text AS on_date, at_other, value::text AS value, currency, contact_id, dims,
            CASE WHEN $10 THEN coalesce((${column} AT TIME ZONE $9)::date, on_date)::text END AS local_day
       FROM metric_facts
     WHERE account_id = $1 AND sub_account_id = ANY ($2::uuid[]) AND metric = $3 AND NOT deleted
       AND ((${column} >= $4 AND ${column} < $5) OR ($8 AND on_date >= $6::date AND on_date < $7::date))`,
    [places[0]?.accountId, places.map((pl) => pl.subAccountId), src.fact, new Date(span.from), new Date(span.to), dates.first, dates.afterLast, !other, zone, p.series || byWeekday],
  );
  if (src.record?.kind === 'opportunity' && dimensions.includes('ownerId')) {
    for (const place of places) {
      const facts = found.filter((fact) => fact.sub_account_id === place.subAccountId);
      if (!facts.length) continue;
      const env = await envOf(reader, place, src.record.kind, await reader.visibilityIn(place), false);
      const owners = await recordValues(db, env, facts.map((fact) => fact.id), 'ownerId');
      for (const fact of facts) fact.dims = { ...fact.dims, ownerId: owners.get(fact.id) ?? null };
    }
  }
  if (src.contactFields || src.latest) await fillFromContacts(reader, places, found, src.contactFields ?? {}, src.latest);
  if (src.ads) await fillFromAds(reader, places, found, src, Object.keys(src.contactFields ?? {})[0] ?? 'source');
  if (byWeekday) {
    for (const r of found) {
      const day = r.local_day;
      if (day !== null) r.dims = { ...r.dims, [WEEKDAY_BREAKDOWN]: String(weekdayOf(day) || 7) };
    }
  }
  let kept = found.filter((r) => Object.entries(src.where ?? {}).every(([k, v]) => r.dims[k] === v));
  if (src.ads) kept = kept.filter((r) => r.dims[AD_BY] !== undefined);
  if (p.filter) kept = kept.filter((r) => factMatches({ ...r.dims, contactId: r.contact_id }, p.filter as Filter));
  if (keysPrefilter) kept = kept.filter((r) => factMatches({ ...r.dims, contactId: r.contact_id }, keysPrefilter));
  const only = reader.onlyContact;
  if (only !== undefined) kept = kept.filter((r) => r.contact_id === only);
  const seesAll = new Set<string>();
  const visible = new Set<string>();
  const seen = await visibilities(reader, places);
  for (const place of places) {
    const visibility = seen.get(place.subAccountId) ?? (await reader.visibilityIn(place));
    if (src.record !== undefined && only === undefined) {
      const ids = await factRecordsSeen(
        reader,
        place,
        p.def,
        src.record,
        visibility,
        kept.filter((r) => r.sub_account_id === place.subAccountId).map((r) => r.id),
        { breakdowns: p.breakdowns, filter: keysPrefilter ? (p.filter ? { all: [p.filter, keysPrefilter] } : keysPrefilter) : p.filter, paths },
      );
      if (ids === 'all') seesAll.add(place.subAccountId);
      else for (const id of ids) visible.add(id);
      continue;
    }
    const siteFigure = purpose === 'figure' && src.siteTotals === true && visibility.viewerId !== null;
    if (!visibility.onlyAssigned || only !== undefined || siteFigure) {
      seesAll.add(place.subAccountId);
      continue;
    }
    const ids = [...new Set(kept.filter((r) => r.sub_account_id === place.subAccountId && r.contact_id).map((r) => r.contact_id as string))];
    if (!ids.length) continue;
    const env = await filterEnv(db, place, 'contact', visibility);
    for (const id of (await queryRecords(db, env, visibility, { ids })).ids) visible.add(id);
  }
  kept = kept.filter((r) => seesAll.has(r.sub_account_id) || (src.record !== undefined && only === undefined ? visible.has(r.id) : r.contact_id !== null && visible.has(r.contact_id)));
  const measure = src.measure;
  const items = kept.map((r): Item => {
    const keys: Item['keys'] = {};
    for (const b of p.breakdowns) {
      const v = b === CLIENT_BREAKDOWN ? r.sub_account_id : r.dims[p.reads[b] ?? b];
      keys[b] = v === null || v === undefined ? null : textOf(v);
    }
    const value = 'sum' in measure ? (measure.sum === 'value' ? Number(r.value) : Number(r.dims[measure.sum] ?? 0)) : 1;
    const micros = 'sum' in measure && measure.sum === 'value' ? microsOf(r.value) : undefined;
    const at = other ? r.at_other : r.at;
    const when = at !== null ? at.getTime() : r.on_date !== null ? startOfDay(r.on_date, zone) : 0;
    const distinct = 'distinct' in measure ? (measure.distinct === 'contact' ? r.contact_id : ((r.dims[measure.distinct] as string | null | undefined) ?? null)) : r.id;
    const hit = 'ratio' in measure ? r.dims[measure.ratio.field] === measure.ratio.is : undefined;
    return { value, ...(micros === undefined ? {} : { micros }), currency: r.currency, keys, at: when, day: r.local_day, distinct, ...(hit === undefined ? {} : { hit }) };
  });
  const records = new Map(kept.map((r) => [`${r.sub_account_id}:${r.id}`, { id: r.id, subAccountId: r.sub_account_id }]));
  return { items, contactIds: [...new Set(kept.map((r) => r.contact_id).filter((c): c is string => c !== null))], records: [...records.values()] };
}

function modeOf(def: MetricDefinition): Mode {
  if (def.source.type === 'facts') {
    if ('distinct' in def.source.measure) return 'distinct';
    if ('ratio' in def.source.measure) return 'ratio';
  }
  return 'sum';
}

async function itemsOf(reader: Reader, def: MetricDefinition, ask: Ask, span: Span, zone: string, paths: NonNullable<Reader['paths']>): Promise<{ total: Item[]; rows: Item[] }> {
  const p = plan(def, ask, paths);
  const src = def.source;
  if (reader.onlyContact !== undefined && src.type !== 'facts') throw forbidden(`${def.name} counts the Sub-account's Records; a Member reads only figures about themselves.`);
  if (src.type === 'records') return recordFigures(reader, ask.places, src, p, span, zone, ask.interval, paths);
  if (src.type === 'facts') {
    const { items } = await factItems(reader, ask.places, src, p, span, zone, paths, 'figure');
    return { total: items, rows: items };
  }
  throw new Error('formulas have no items');
}

function trendOf(current: number | null, previous: number | null): { change: number | null; trend: 'up' | 'down' | 'flat' } {
  const c = current ?? 0;
  const p = previous ?? 0;
  return { change: p === 0 ? null : (c - p) / p, trend: c > p ? 'up' : c < p ? 'down' : 'flat' };
}

function combine(op: FormulaSource['op'], a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  switch (op) {
    case 'ratio':
      return b === 0 ? null : a / b;
    case 'sum':
      return a + b;
    case 'difference':
      return a - b;
    case 'product':
      return a * b;
  }
}

function combineFigures(op: FormulaSource['op'], a: { total: Figure; unit: string } | undefined, b: { total: Figure; unit: string } | undefined, note: Exactness): number | null {
  const x = a?.total.value ?? null;
  const y = b?.total.value ?? null;
  if (!a || !b || x === null || y === null) return null;
  const aMoney = a.unit === 'money';
  const bMoney = b.unit === 'money';
  if (aMoney && bMoney && a.total.currency !== b.total.currency && !((op === 'sum' || op === 'difference') && (x === 0 || y === 0))) return null;
  if ((op === 'sum' || op === 'difference') && aMoney !== bMoney) return null;
  if (op === 'product' && aMoney && bMoney) return null;
  if ((op === 'sum' || op === 'difference') && aMoney && Number.isInteger(x) && Number.isInteger(y)) {
    const result = asNumber(op === 'sum' ? BigInt(x) + BigInt(y) : BigInt(x) - BigInt(y));
    if (!result.exact) note.exact = false;
    return result.amountMicros;
  }
  const value = combine(op, x, y);
  return value === null ? null : round(value);
}

function formulaCurrency(a: { total: Figure; unit: string } | undefined, b: { total: Figure; unit: string } | undefined): string {
  if (a?.unit === 'money' && a.total.value === 0 && b?.unit === 'money' && b.total.currency !== null) return b.total.currency;
  return a?.total.currency ?? DEFAULT_CURRENCY;
}

function formulaRows(op: FormulaSource['op'], names: readonly string[], unit: string, a: Omit<MetricResult, 'previous'> | undefined, b: Omit<MetricResult, 'previous'> | undefined, scaled: (v: number | null) => number | null, note: Exactness): MetricResult['rows'] {
  const keyOf = (k: Readonly<Record<string, string | null>>) => JSON.stringify(names.map((n) => k[n] ?? null));
  const ra = new Map((a?.rows ?? []).map((r) => [keyOf(r.key), r]));
  const rb = new Map((b?.rows ?? []).map((r) => [keyOf(r.key), r]));
  const none: Figure = { value: 0, currency: null, byCurrency: [] };
  const out: MetricResult['rows'] = [];
  for (const id of new Set([...ra.keys(), ...rb.keys()])) {
    const x = ra.get(id);
    const y = rb.get(id);
    const key = (x ?? y)?.key;
    if (!a || !b || !key) continue;
    const pa = { total: x ?? { ...none, currency: a.unit === 'money' ? (y?.currency ?? null) : null }, unit: a.unit };
    const pb = { total: y ?? { ...none, currency: b.unit === 'money' ? (x?.currency ?? null) : null }, unit: b.unit };
    const value = scaled(combineFigures(op, pa, pb, note));
    out.push({ key, value, currency: unit === 'money' && value !== null ? formulaCurrency(pa, pb) : null, byCurrency: [] });
  }
  return out.sort((p, q) => (q.value ?? 0) - (p.value ?? 0));
}

async function answer(reader: Reader, def: MetricDefinition, ask: Ask, span: Span, zone: string, paths: NonNullable<Reader['paths']>, depth: number): Promise<Omit<MetricResult, 'previous'>> {
  const note: Exactness = { exact: def.exact };
  const base = { metric: def.key, period: isoSpan(span), timeZone: zone, unit: def.unit, gaps: [] as MetricResult['gaps'] };
  if (def.source.type === 'formula') {
    const { op } = def.source;
    const scale = def.source.scale ?? 1;
    const scaled = (v: number | null) => (v === null || scale === 1 ? v : round(v * scale));
    if (depth > 4) throw invalid(paths.metric ?? 'metric', `${def.name} refers to itself through other Metrics.`);
    const names = ask.breakdowns ?? [];
    const other = names.find((n) => !def.breakdowns.includes(n));
    if (names.length && !def.breakdowns.length) throw invalid(paths.breakdowns ?? 'breakdowns', `${def.name} cannot be broken down. It allows: none.`);
    if (other !== undefined) throw invalid(paths.breakdowns ?? 'breakdowns', `${def.name} cannot be broken down by "${other}". It allows: ${allowedList(def.breakdowns)}.`);
    const place = ask.places[0];
    if (!place) throw notFound();
    const parts = [];
    for (const key of def.source.metrics) {
      const { def: inner } = await resolveMetric(reader, place, key, paths.metric ?? 'metric');
      parts.push(await answer(reader, inner, { ...ask, metric: key, breakdowns: names, dateBy: undefined, model: undefined }, span, zone, paths, depth + 1));
    }
    const [a, b] = parts;
    if (parts.some((part) => !part.exact)) note.exact = false;
    const seen = new Set<string>();
    base.gaps = parts.flatMap((part) => part.gaps).filter((g) => !seen.has(JSON.stringify(g)) && Boolean(seen.add(JSON.stringify(g))));
    const value = scaled(combineFigures(op, a, b, note));
    const currency = def.unit === 'money' && value !== null ? formulaCurrency(a, b) : null;
    const series = (a?.series ?? []).map((s, i) => {
      const other = b?.series[i];
      const pa = a ? { total: s, unit: a.unit } : undefined;
      const pb = b && other ? { total: other, unit: b.unit } : undefined;
      const at = scaled(combineFigures(op, pa, pb, note));
      return { date: s.date, value: at, currency: def.unit === 'money' && at !== null ? formulaCurrency(pa, pb) : null, byCurrency: [] };
    });
    const rows = names.length ? formulaRows(op, names, def.unit, a, b, scaled, note) : [];
    return { ...base, exact: note.exact, total: { value, currency, byCurrency: [] }, rows, series };
  }
  const items = await itemsOf(reader, def, ask, span, zone, paths);
  const mode = modeOf(def);
  const money = def.unit === 'money';
  const here = money ? await currencyHere(reader, ask.places) : DEFAULT_CURRENCY;
  const total = figureOf(items.total, mode, money, here, note);
  const resultRows: MetricResult['rows'] = [];
  const names = ask.breakdowns ?? [];
  if (names.length) {
    const groups = new Map<string, { key: Record<string, string | null>; items: Item[] }>();
    for (const { key, item } of expand(items.rows, names)) {
      const id = JSON.stringify(names.map((n) => key[n] ?? null));
      const group = groups.get(id) ?? { key, items: [] };
      group.items.push(item);
      groups.set(id, group);
    }
    for (const group of groups.values()) resultRows.push({ key: group.key, ...figureOf(group.items, mode, money, here, note) });
    resultRows.sort((x, y) => (y.value ?? 0) - (x.value ?? 0));
  }
  const series: MetricResult['series'] = [];
  if (ask.interval) {
    const byBucket = new Map<string, Item[]>();
    for (const item of items.total) {
      const b = bucketOf((item.day ?? dateOf(item.at, zone)) as LocalDate, ask.interval);
      const bucket = byBucket.get(b);
      if (bucket) bucket.push(item);
      else byBucket.set(b, [item]);
    }
    for (const date of buckets(span, zone, ask.interval)) series.push({ date, ...figureOf(byBucket.get(date) ?? [], mode, money, here, note) });
  }
  return { ...base, exact: note.exact, total, rows: resultRows, series, gaps: await gapsOf(reader, def, ask, span, zone) };
}

async function gapsOf(reader: Reader, def: MetricDefinition, ask: Ask, span: Span, zone: string): Promise<MetricResult['gaps']> {
  const source = def.gaps;
  const place = ask.places[0];
  if (!source || def.source.type !== 'facts' || !reader.lookup || !place || ask.places.length !== 1) return [];
  const listed = await reader.lookup(source.tool, source.input);
  if (!listed.ok) return [];
  let stopped = source.stopped(listed.data);
  if (stopped.length === 0) return [];
  if (ask.filter) {
    const fields = [...new Set([...def.filters, source.field])];
    const kinds = await rows<{ d: Record<string, unknown> | null }>(
      reader.db,
      `SELECT DISTINCT (SELECT jsonb_object_agg(k, dims -> k) FROM unnest($4::text[]) k) AS d FROM metric_facts
        WHERE sub_account_id = $1 AND account_id = $2 AND metric = $3 AND NOT deleted`,
      [place.subAccountId, place.accountId, def.source.fact, fields],
    );
    const filter = ask.filter;
    const inScope = new Set(kinds.filter((k) => factMatches(k.d ?? {}, filter)).map((k) => textOf(k.d?.[source.field] ?? '')));
    stopped = stopped.filter((a) => inScope.has(a.id));
  }
  const first = dateOf(span.from, zone);
  const end = [dateOf(span.to - 1, zone), dateOf(reader.now, zone)].sort()[0] ?? first;
  const out: MetricResult['gaps'] = [];
  for (const a of stopped) {
    const since = a.since === null ? first : dateOf(Date.parse(a.since), zone);
    const from = since > first ? since : first;
    if (from <= end) out.push({ from, to: end, reason: a.reason });
  }
  return out;
}

export function zoneOf(ask: { timeZone?: string | undefined }): string {
  return ask.timeZone ?? DEFAULT_ZONE;
}

export async function runQuery(reader: Reader, ask: Ask): Promise<MetricResult> {
  const place = ask.places[0];
  if (!place) throw notFound();
  const read = async () => {
    const { def } = await resolveMetric(reader, place, ask.metric, reader.paths?.metric ?? 'metric');
    return runDefinition(reader, def, ask);
  };
  if (!ask.saved) return read();
  const places = ask.places.map((p) => [p.accountId, p.subAccountId]);
  return once(reader, `figure|${canonicalJson({ ...ask, places })}`, read);
}

async function modulesOf(reader: Reader, def: MetricDefinition, place: Place | undefined, seen: Set<string> = new Set()): Promise<Set<string>> {
  const out = new Set([def.module, ...(def.views ?? [])]);
  if (def.source.type === 'records' && place) out.add((await resolveKind(reader.db, place, def.source.kind)).module);
  if (def.source.type !== 'formula' || seen.has(def.key)) return out;
  seen.add(def.key);
  for (const key of def.source.metrics) {
    const inner = reader.registry.get(key) ?? (place && customId(key) !== null ? (await resolveMetric(reader, place, key).catch(() => null))?.def : undefined);
    if (inner) for (const m of await modulesOf(reader, inner, place, seen)) out.add(m);
  }
  return out;
}

async function requireViews(reader: Reader, def: MetricDefinition, places: readonly Place[]): Promise<void> {
  for (const module of await modulesOf(reader, def, places[0])) {
    const refused = () => forbidden(`Your Role does not allow you to ${rightInWords(module, 'view')}, whose figures ${def.name} reads.`);
    const mayViewIn = reader.mayViewIn?.bind(reader);
    if (mayViewIn) {
      const key = canonicalJson(places.map((p) => [p.accountId, p.subAccountId]));
      const allowed = await once(reader, `views|${module}|${key}`, () => mayViewIn(module, places));
      if (places.some((place) => !allowed.has(place.subAccountId))) throw refused();
      continue;
    }
    for (const place of places) {
      if (!(await reader.mayView(module, place))) throw refused();
    }
  }
}

export interface FigureReads {
  fields: Map<string, Set<string>>;
  views: Set<string>;
  metrics: Set<string>;
}

export async function figureReads(reader: Reader, place: Place, def: MetricDefinition, filter: Filter | null, into: FigureReads, seen: Set<string> = new Set()): Promise<void> {
  into.metrics.add(def.key);
  for (const module of await modulesOf(reader, def, place)) into.views.add(module);
  const add = (kind: string, field: string) => {
    const keys = into.fields.get(kind) ?? new Set<string>();
    keys.add(field);
    into.fields.set(kind, keys);
  };
  const src = def.source;
  if (src.type === 'records') {
    if (src.sum !== undefined) add(src.kind, src.sum);
    for (const field of [...filterFields((src.filter as Filter | undefined) ?? null), ...filterFields(filter)]) add(src.kind, own(src.aliases, field) ?? own(src.latest, field) ?? field);
    return;
  }
  if (src.type === 'facts') {
    const record = src.record;
    if (record !== undefined && record.sum !== undefined) add(record.kind, record.sum);
    for (const field of filterFields(filter)) if (record?.fields?.includes(field)) add(record.kind, field);
    const reads = filterFields(filter).flatMap((field) => own(src.contactFields, field) ?? own(src.latest, field) ?? []);
    if (reads.length === 0) return;
    const hidden = hiddenKeys(await loadFields(reader.db, place, 'contact'), await reader.visibilityIn(place));
    for (const read of reads) if (!hidden.has(read)) add('contact', read);
    return;
  }
  if (seen.has(def.key)) return;
  seen.add(def.key);
  for (const key of src.metrics) {
    const inner = reader.registry.get(key) ?? (customId(key) !== null ? (await resolveMetric(reader, place, key)).def : undefined);
    if (inner) await figureReads(reader, place, inner, filter, into, seen);
  }
}

export async function viewsMetric(reader: Reader, def: MetricDefinition, places: readonly Place[]): Promise<boolean> {
  try {
    await requireViews(reader, def, places);
    return true;
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'forbidden') return false;
    throw error;
  }
}

async function visibilities(reader: Reader, places: readonly Place[]): Promise<Map<string, RecordVisibility>> {
  if (reader.visibilityAcross) return reader.visibilityAcross(places);
  const out = new Map<string, RecordVisibility>();
  for (const place of places) out.set(place.subAccountId, await reader.visibilityIn(place));
  return out;
}

function seesEvery(visibility: RecordVisibility, module: string): boolean {
  return !visibility.onlyAssigned && (visibility.recordIds?.length ?? 0) === 0 && visibility.modulesOff?.includes(module) !== true;
}

export async function runDefinition(reader: Reader, def: MetricDefinition, ask: Ask): Promise<MetricResult> {
  await requireViews(reader, def, ask.places);
  const paths = reader.paths ?? {};
  const zone = zoneOf(ask);
  const span = resolvePeriod(ask.period, zone, reader.now, paths.period ?? 'period');
  if (def.source.type !== 'formula') checkValues(def, ask.filter ?? null, paths.filter ?? 'filter');
  const current = await answer(reader, def, ask, span, zone, paths, 0);
  if (!ask.compare) return { ...current, previous: null };
  const before = previousOf(span, ask.compare, zone);
  const prior = await answer(reader, def, { ...ask, breakdowns: [] }, before, zone, paths, 0);
  return { ...current, exact: current.exact && prior.exact, previous: { compare: ask.compare, period: isoSpan(before), total: prior.total, series: prior.series, ...trendOf(current.total.value, prior.total.value) } };
}

export async function recordsBehind(
  reader: Reader,
  def: MetricDefinition,
  ask: Ask,
  key: Readonly<Record<string, string | null>> | null,
  page: { offset: number; limit: number },
): Promise<{ records: { kind: string; id: string; name: string }[]; count: number }> {
  await requireViews(reader, def, ask.places);
  const paths = reader.paths ?? {};
  const zone = zoneOf(ask);
  const span = resolvePeriod(ask.period, zone, reader.now, paths.period ?? 'period');
  const p = plan(def, { ...ask, breakdowns: Object.keys(key ?? {}) }, paths);
  const src = def.source;
  const figureOf = (field: string) => src.type === 'records' && isFigure(KINDS[src.kind], own(p.reads, field) ?? field);
  const figureKey: Record<string, string | null> = {};
  const filtered: Filter[] = [];
  for (const [field, value] of Object.entries(key ?? {})) {
    const read = own(p.reads, field) ?? field;
    if (figureOf(field)) {
      if (!def.breakdowns.includes(field)) throw invalid(paths.breakdowns ?? 'key', `${def.name} cannot be broken down by "${field}". It allows: ${allowedList([...def.breakdowns, CLIENT_BREAKDOWN])}.`);
      figureKey[read] = value;
    } else filtered.push(value === null ? { field: read, op: 'empty' } : { field: read, op: 'is', value });
  }
  const keyFilter: Filter | null = key && filtered.length ? { all: filtered } : null;
  const found: { kind: string; id: string; subAccountId: string }[] = [];
  if (src.type === 'records') {
    for (const place of ask.places) {
      const { ids } = await recordItems(reader, place, src, { ...p, breakdowns: [] }, span, paths, keyFilter, Object.keys(figureKey).length ? figureKey : undefined);
      for (const id of ids) found.push({ kind: src.kind, id, subAccountId: place.subAccountId });
    }
  } else if (src.type === 'facts') {
    const { contactIds, records } = await factItems(reader, ask.places, src, { ...p, breakdowns: [] }, span, zone, paths, 'records', keyFilter);
    if (src.record !== undefined && reader.onlyContact === undefined) {
      for (const r of records) found.push({ kind: src.record.kind, id: r.id, subAccountId: r.subAccountId });
    } else if (reader.onlyContact !== undefined) {
      for (const id of contactIds) found.push({ kind: 'contact', id, subAccountId: ask.places[0]?.subAccountId ?? '' });
    } else {
      const seenIn = new Map<string, string>();
      for (const place of ask.places) {
        const left = contactIds.filter((id) => !seenIn.has(id));
        if (left.length === 0) break;
        const visibility = await reader.visibilityIn(place);
        const env = await envOf(reader, place, 'contact', visibility, false);
        for (const id of (await queryRecords(reader.db, env, visibility, { ids: left })).ids) seenIn.set(id, place.subAccountId);
      }
      for (const id of contactIds) {
        const subAccountId = seenIn.get(id);
        if (subAccountId !== undefined) found.push({ kind: 'contact', id, subAccountId });
      }
    }
  }
  const slice = found.slice(page.offset, page.offset + page.limit);
  const names = new Map<string, string>();
  for (const place of ask.places) {
    const mine = slice.filter((f) => f.subAccountId === place.subAccountId).map((f) => f.id);
    if (mine.length === 0) continue;
    for (const [id, name] of await recordNames(reader.db, place.subAccountId, mine, await reader.visibilityIn(place))) names.set(id, name);
  }
  return { records: slice.map((f) => ({ kind: f.kind, id: f.id, name: names.get(f.id) ?? '' })), count: found.length };
}

export async function columnValues(reader: Reader, place: Place, kind: string, ids: readonly string[], columns: readonly string[]): Promise<{ columns: string[]; values: Map<string, unknown>[] }> {
  const env = await filterEnv(reader.db, place, kind, seenAs(reader, await reader.visibilityIn(place)));
  const shown = columns.filter((c) => !env.hidden.has(c));
  const values: Map<string, unknown>[] = [];
  for (const c of shown) {
    try {
      values.push(await recordValues(reader.db, env, ids, c, 'columns'));
    } catch {
      values.push(new Map());
    }
  }
  return { columns: shown, values };
}
