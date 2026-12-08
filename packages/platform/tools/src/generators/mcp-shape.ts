// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { MONEY_INPUT_WORDS } from '@mados/shared/money-input';
import type { AnyTool } from '../define-tool.ts';
import type { ToolErrorBody } from '../errors.ts';
import { MONTH_WORDS, formatOfPattern } from '../plain-words.ts';
import type { JsonSchema } from './json-schema.ts';

export const MCP_NAME_MAX = 64;
export const DESCRIPTION_SENTENCES = 4;
export const DESCRIPTION_CHARS = 600;
export const SCHEMA_CHARS = 1024;
export const RESULT_CHARS = 24_000;
export const CSV_EXPIRY = 'Export pages expire at most 24 hours after a call with an operation_id, or 10 minutes after a lean call that omitted it.';

export function pagesCsv(tool: AnyTool): boolean {
  return tool.sensitive !== false && tool.sensitive.kind === 'bulk-export' && 'csv' in tool.output.shape && 'fileName' in tool.output.shape;
}

export const DEFAULT_LIMIT = 25;

export const MCP_META_NAMES: ReadonlySet<string> = new Set(['actions_search', 'actions_run_read', 'actions_run_write', 'search', 'execute']);

const PLATFORM_FIELDS = new WeakSet<object>();

export function platformField<S extends z.ZodType>(schema: S): S {
  const marked = schema.clone();
  PLATFORM_FIELDS.add(marked);
  return marked;
}

function innerOf(schema: unknown): unknown {
  let at = schema;
  for (let i = 0; i < 10; i++) {
    const def = (at as { _zod?: { def?: { innerType?: unknown } } } | null)?._zod?.def;
    if (def?.innerType === undefined) return at;
    if (PLATFORM_FIELDS.has(at as object)) return at;
    at = def.innerType;
  }
  return at;
}

export function platformFieldsOf(input: { shape: Record<string, unknown> }): Set<string> {
  return new Set(Object.entries(input.shape).filter(([, field]) => PLATFORM_FIELDS.has(field as object) || PLATFORM_FIELDS.has(innerOf(field) as object)).map(([name]) => name));
}

export function withoutFields(schema: JsonSchema, fields: ReadonlySet<string>): JsonSchema {
  if (fields.size === 0) return schema;
  const properties = Object.fromEntries(Object.entries((schema['properties'] ?? {}) as Record<string, unknown>).filter(([name]) => !fields.has(name)));
  const required = Array.isArray(schema['required']) ? (schema['required'] as string[]).filter((name) => !fields.has(name)) : undefined;
  return { ...schema, properties, ...(required === undefined ? {} : { required }) };
}

export function alsoNeeds(tool: AnyTool): { alsoNeeds?: { right: string; for: string }[] } {
  const needs = tool.needs ?? [];
  return needs.length === 0 ? {} : { alsoNeeds: needs.map((need) => ({ right: `${need.module ?? tool.permission.module}.${need.action}`, for: need.for })) };
}

export function mcpName(toolName: string): string {
  return toolName.replace(/[.-]/g, '_');
}

const BY_MCP_NAME = new Map<string, string>();

export function rememberToolNames(names: readonly string[]): void {
  for (const name of names) BY_MCP_NAME.set(mcpName(name), name);
}

export function toolName(schema: z.ZodString = z.string().min(1).max(200)): z.ZodString {
  return schema.overwrite((name) => (name.includes('_') ? (BY_MCP_NAME.get(name) ?? name) : name));
}

export function deletes(toolName: string): boolean {
  return /^(delete|purge|erase)/.test(toolName.slice(toolName.lastIndexOf('.') + 1));
}

const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|approx|incl)\.$/i;

export function sentencesOf(text: string): string[] {
  const plain = text.replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
    else if ((c === '.' || c === '!' || c === '?') && depth === 0 && plain[i + 1] === ' ') {
      const sentence = plain.slice(start, i + 1).trim();
      if (ABBREVIATIONS.test(sentence)) continue;
      out.push(sentence);
      start = i + 1;
    }
  }
  const rest = plain.slice(start).trim();
  if (rest !== '') out.push(rest);
  return out;
}

export function cut(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const room = text.slice(0, Math.max(chars - 1, 1));
  const space = room.lastIndexOf(' ');
  return `${(space > chars / 2 ? room.slice(0, space) : room).replace(/[\s,;:(-]+$/, '')}…`;
}

export function clause(sentence: string, chars: number): string {
  if (sentence.length <= chars) return sentence;
  const least = Math.min(40, Math.floor(chars / 2));
  let depth = 0;
  let comma = -1;
  for (let i = 0; i < Math.min(sentence.length, chars); i++) {
    const c = sentence[i];
    const breaks = depth === 0 && i >= least && ((c === ':' || c === ';') || (c === ' ' && (sentence[i + 1] === '(' || sentence[i + 1] === '—' || sentence[i + 1] === '[')));
    if (breaks) return `${sentence.slice(0, i).replace(/[\s,;:]+$/, '')}.`;
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    else if (c === ',' && depth === 0 && i >= least) comma = i;
  }
  return comma > 0 ? `${sentence.slice(0, comma)}.` : cut(sentence, chars);
}

export function shortText(text: string, sentences: number, chars: number): string {
  let out = '';
  let taken = 0;
  for (const sentence of sentencesOf(text)) {
    if (taken >= sentences) break;
    const next = out === '' ? sentence : `${out} ${sentence}`;
    if (next.length > chars) break;
    out = next;
    taken++;
  }
  return out === '' ? clause(sentencesOf(text)[0] ?? '', chars) : out;
}

const DOTTED = /\b[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\b/g;

export function mcpNamesIn(text: string, isTool: (name: string) => boolean): string {
  return text.replace(DOTTED, (name) => (isTool(name) ? mcpName(name) : name));
}

export function mcpNamesInSchema(schema: JsonSchema, isTool: (name: string) => boolean): JsonSchema {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isNode(node)) return node;
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, key === 'description' && typeof value === 'string' ? mcpNamesIn(value, isTool) : walk(value)]));
  };
  return walk(schema) as JsonSchema;
}

export function toolDescription(description: string, notes: readonly string[] = []): string {
  const tail = notes.join(' ');
  const room = DESCRIPTION_CHARS - (tail === '' ? 0 : tail.length + 1);
  const own = shortText(description, Math.max(DESCRIPTION_SENTENCES - notes.length, 1), Math.max(room, 120));
  return tail === '' ? own : `${own} ${tail}`;
}

const NOTES = new Set<string>(MONEY_INPUT_WORDS);

export function modelNote<S extends z.ZodType>(schema: S, text: string): S {
  NOTES.add(text);
  return schema.describe(text);
}

type Level = 0 | 1 | 2 | 3;

const SAFE = Number.MAX_SAFE_INTEGER;
const BOUNDS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'propertyNames', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'format']);

const isNode = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function typeWord(node: Record<string, unknown>): string {
  const type = node['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return (type.find((t) => t !== 'null') as string | undefined) ?? 'string';
  const options: unknown = node['anyOf'] ?? node['oneOf'];
  if (Array.isArray(options)) {
    const first: unknown = (options as unknown[]).find((option) => isNode(option) && option['type'] !== 'null');
    if (isNode(first)) return typeWord(first);
  }
  return node['properties'] !== undefined ? 'object' : node['items'] !== undefined ? 'array' : 'string';
}

function plainer(node: Record<string, unknown>): Record<string, unknown> {
  const options = node['anyOf'];
  if (Array.isArray(options)) {
    const kept = options.filter((option) => !(isNode(option) && option['type'] === 'null'));
    const rest = Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'anyOf'));
    const words = (option: unknown) => isNode(option) && option['type'] === 'string' && (Array.isArray(option['enum']) || option['const'] !== undefined);
    const text = (option: unknown) => isNode(option) && option['type'] === 'string' && option['enum'] === undefined && option['const'] === undefined;
    if (kept.length === 2 && kept.some(words) && kept.some(text)) return { ...rest, type: 'string' };
    const only: unknown = kept[0];
    if (kept.length === 1 && isNode(only)) return plainer({ ...rest, ...only });
    if (kept.length !== options.length) return { ...rest, anyOf: kept };
  }
  const type = node['type'];
  if (Array.isArray(type)) {
    const kept = type.filter((t) => t !== 'null');
    if (kept.length === 1) return { ...node, type: kept[0] };
  }
  return node;
}

export function compactSchema(schema: JsonSchema, level: Level = 0, descriptionChars?: number): JsonSchema {
  const limit = (depth: number): number => {
    if (descriptionChars !== undefined) return descriptionChars;
    if (level >= 2) return 0;
    if (level === 1) return depth <= 1 ? 80 : 0;
    return 150;
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, depth));
    if (node === null || typeof node !== 'object') return node;
    const source = level >= 2 ? plainer(node as Record<string, unknown>) : (node as Record<string, unknown>);
    if (level === 3 && depth >= 2) {
      const items = source['items'];
      const said = source['description'] ?? (isNode(items) ? items['description'] : undefined);
      return typeof said === 'string' && NOTES.has(said) ? { type: typeWord(source), description: said } : { type: typeWord(source) };
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (key === '$schema') continue;
      if (key === 'description' && typeof value === 'string' && NOTES.has(value)) {
        out[key] = value;
        continue;
      }
      if (key === 'additionalProperties' && (value === false || (level >= 2 && isNode(value) && Object.keys(value).length === 0))) continue;
      if ((key === 'minimum' && value === -SAFE) || (key === 'maximum' && value === SAFE)) continue;
      if (level >= 1 && key === 'default') continue;
      if (level >= 2 && BOUNDS.has(key) && !(key === 'format' && (value === 'uuid' || value === 'date' || value === 'date-time'))) continue;
      if (key === 'pattern' || key === 'patternProperties' || key === 'propertyNames') {
        const format = key === 'pattern' && typeof value === 'string' && typeof source['format'] !== 'string' ? formatOfPattern(value) : null;
        if (format === 'month') {
          if (typeof source['description'] !== 'string') out['description'] = MONTH_WORDS;
        } else if (format !== null) out['format'] = format;
        continue;
      }
      if (key === 'description' && typeof value === 'string') {
        const chars = limit(depth);
        if (chars > 0) out[key] = Number.isFinite(chars) ? shortText(value, 2, chars) : value;
        continue;
      }
      if (key === 'properties' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
        out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, property]) => [name, walk(property, depth + 1)]));
        continue;
      }
      out[key] = walk(value, depth);
    }
    return out;
  };
  return walk(schema, 0) as JsonSchema;
}

export function fitSchema(schema: JsonSchema, extra: Record<string, unknown> = {}): JsonSchema {
  let last: JsonSchema = schema;
  for (const level of [0, 1, 2, 3] as const) {
    const compact = compactSchema(schema, level);
    const properties = (compact['properties'] ?? {}) as Record<string, unknown>;
    last = Object.keys(extra).length === 0 ? compact : { ...compact, type: compact['type'] ?? 'object', properties: { ...properties, ...extra } };
    if (JSON.stringify(last).length <= SCHEMA_CHARS) return last;
  }
  return last;
}

export function paramSummary(schema: JsonSchema, chars = 300): string {
  const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as string[]) : []);
  const parts = Object.entries(properties).map(([name, property]) => `${name}${required.has(name) ? '' : '?'}: ${typeText(property)}`);
  return parts.length === 0 ? '{}' : cut(`{ ${parts.join('; ')} }`, chars);
}

function typeText(schema: JsonSchema | undefined, depth = 0): string {
  if (schema === undefined) return 'any';
  if (Array.isArray(schema['enum'])) {
    const values = (schema['enum'] as unknown[]).map((value) => JSON.stringify(value));
    return values.length > 6 ? `${values.slice(0, 6).join('|')}|…` : values.join('|');
  }
  if (schema['const'] !== undefined) return JSON.stringify(schema['const']);
  const options = (schema['anyOf'] ?? schema['oneOf']) as JsonSchema[] | undefined;
  if (Array.isArray(options)) return [...new Set(options.map((option) => typeText(option, depth + 1)))].join('|');
  if (typeof schema['$ref'] === 'string') return 'object';
  const type = schema['type'];
  if (type === 'string') return typeof schema['format'] === 'string' ? schema['format'] : 'string';
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'null') return 'null';
  if (type === 'array') {
    const item = typeText(schema['items'] as JsonSchema | undefined, depth + 1);
    return item.includes('|') ? `(${item})[]` : `${item}[]`;
  }
  if (type === 'object') return 'object';
  return 'any';
}

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
};

export function withoutNulls(value: unknown, top = true): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutNulls(item, false));
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === null || field === undefined) continue;
    const many = SAID_ONCE.find(([single]) => single === key)?.[1];
    const listed = many === undefined ? undefined : value[many];
    if (Array.isArray(listed) && listed.some((entry) => isPlain(entry) && entry['primary'] === true && entry['value'] === field)) continue;
    const kept = withoutNulls(field, false);
    if (!top && ((Array.isArray(kept) && kept.length === 0) || (isPlain(kept) && Object.keys(kept).length === 0))) continue;
    out[key] = kept;
  }
  return out;
}

export const SAID_ONCE: readonly (readonly [string, string])[] = [
  ['email', 'emails'],
  ['phone', 'phones'],
];

export const LIST_TEXT_CHARS = 200;

export function clipListTexts(value: unknown, chars = LIST_TEXT_CHARS, inList = false): unknown {
  if (Array.isArray(value)) return value.map((item) => clipListTexts(item, chars, true));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, clipListTexts(field, chars, inList)]));
  return inList && typeof value === 'string' && value.length > chars && /\s/.test(value) ? cut(value, chars) : value;
}

interface Spot {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
  path: string;
}

function spots(value: unknown, texts: boolean, path = ''): Spot[] {
  const found: Spot[] = [];
  const visit = (holder: Record<string, unknown> | unknown[], key: string | number, child: unknown, at: string) => {
    if (Array.isArray(child)) {
      if (!texts && child.length > 0) found.push({ holder, key, path: at });
      for (const spot of spots(child, texts, at)) found.push(spot);
    } else if (isPlain(child)) {
      for (const spot of spots(child, texts, at)) found.push(spot);
    } else if (texts && typeof child === 'string' && child.length > 200) found.push({ holder, key, path: at });
  };
  if (Array.isArray(value)) value.forEach((child, index) => visit(value, index, child, `${path}[${index}]`));
  else if (isPlain(value)) for (const [key, child] of Object.entries(value)) visit(value, key, child, path === '' ? key : `${path}.${key}`);
  return found;
}

const sizeOf = (value: unknown): number => JSON.stringify(value)?.length ?? 0;
const get = (spot: Spot): unknown => (Array.isArray(spot.holder) ? spot.holder[spot.key as number] : spot.holder[spot.key as string]);
const put = (spot: Spot, value: unknown): void => {
  if (Array.isArray(spot.holder)) spot.holder[spot.key as number] = value;
  else spot.holder[spot.key as string] = value;
};

export function fitResult(data: Record<string, unknown>, chars = RESULT_CHARS): Record<string, unknown> {
  if (sizeOf(data) <= chars) return data;
  const notes: string[] = [];
  const room = chars - 400;
  for (let round = 0; round < 20 && sizeOf(data) > room; round++) {
    const lists = spots(data, false).map((spot) => ({ spot, size: sizeOf(get(spot)) })).sort((a, b) => b.size - a.size);
    const longest = lists[0];
    if (longest === undefined) break;
    const list = get(longest.spot) as unknown[];
    let low = 0;
    let high = list.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      put(longest.spot, list.slice(0, mid));
      if (sizeOf(data) <= room) low = mid;
      else high = mid - 1;
    }
    put(longest.spot, list.slice(0, low));
    notes.push(`${longest.spot.path} shows ${low} of ${list.length}`);
  }
  for (let round = 0; round < 20 && sizeOf(data) > room; round++) {
    const texts = spots(data, true).map((spot) => ({ spot, size: sizeOf(get(spot)) })).sort((a, b) => b.size - a.size);
    const longest = texts[0];
    if (longest === undefined) break;
    const text = get(longest.spot) as string;
    const over = sizeOf(data) - room;
    put(longest.spot, `${text.slice(0, Math.max(text.length - over - 1, 0))}…`);
    notes.push(`${longest.spot.path} is cut short`);
  }
  data['truncated'] = true;
  data['note'] = `The answer was too long: ${notes.join('; ')}. Ask again with a smaller limit, or narrow it with a filter or search.`;
  return data;
}

export function csvPage(data: Record<string, unknown>, operationId: string, offset: number | undefined, budget = RESULT_CHARS): { data: Record<string, unknown> } | { error: ToolErrorBody } {
  const csv = data['csv'];
  if (typeof csv !== 'string') return { error: { code: 'internal', message: 'The export did not return its CSV.' } };
  if (offset === undefined && sizeOf(data) <= budget) return { data };
  offset ??= 0;
  if (offset > csv.length || splitsPair(csv, offset)) return { error: { code: 'invalid_input', message: 'Use the csv_offset returned by this export.' } };
  const note = 'Append each csv slice in order. If csv_page.next_offset is present, repeat the same action, input, Sub-account and approval_id with csv_page.operation_id as operation_id and next_offset as csv_offset.';
  const page = { ...data, csv: '', note, csv_page: { operation_id: operationId, offset, total_chars: csv.length, next_offset: csv.length } };
  const room = budget - sizeOf(page);
  if (room < 12) return { error: { code: 'invalid_input', message: 'The export metadata exceeds the MCP response limit. Download this export through REST.' } };
  let low = 0;
  let high = Math.min(csv.length - offset, budget);
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    if (sizeOf(csv.slice(offset, offset + n)) - 2 <= room) low = n;
    else high = n - 1;
  }
  let end = offset + low;
  if (splitsPair(csv, end)) end--;
  return { data: { ...page, csv: csv.slice(offset, end), csv_page: { operation_id: operationId, offset, total_chars: csv.length, ...(end < csv.length ? { next_offset: end } : {}) } } };
}

function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function summaryOf(data: Record<string, unknown>, place: { id: string; name?: string } | null): string {
  const parts: string[] = [];
  if (place !== null) parts.push(`In ${place.name ?? place.id}.`);
  const lists = (Object.entries(data).filter(([, value]) => Array.isArray(value)) as [string, unknown[]][]).sort((a, b) => b[1].length - a[1].length);
  const count = typeof data['count'] === 'number' ? data['count'] : undefined;
  const [main] = lists;
  const paged = count !== undefined || 'cursor' in data || 'nextCursor' in data;
  if (main !== undefined && (lists.length === 1 || paged)) parts.push(`${main[1].length}${count !== undefined && count !== main[1].length ? ` of ${count}` : ''} ${main[0]}.`);
  if (typeof data['cursor'] === 'string' || typeof data['nextCursor'] === 'string') parts.push('More follow: pass cursor for the next page.');
  if (data['truncated'] === true && typeof data['note'] === 'string') parts.push(data['note']);
  return parts.join(' ');
}
