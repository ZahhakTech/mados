// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isInternalAgent } from '@mados/shared';
import * as z from 'zod';
import type { FieldProblem } from './errors.ts';
import type { JsonSchema } from './generators/json-schema.ts';
import { platformField, withoutFields } from './generators/mcp-shape.ts';

const MODEL_SURFACES: ReadonlySet<string> = new Set(['mcp', 'in-app-assistant']);

export function modelCall(surface: string, principalKind: string): boolean {
  return MODEL_SURFACES.has(surface) || isInternalAgent(principalKind) || principalKind === 'live-ai-agent';
}

export function nulCharacters(value: unknown, path: readonly (string | number)[] = []): FieldProblem[] {
  const at = (p: readonly (string | number)[]) => (p.length === 0 ? 'input' : p.map(String).join('.'));
  if (typeof value === 'string') return value.includes('\u0000') ? [{ path: at(path), message: 'Text cannot hold a NUL character.' }] : [];
  if (Array.isArray(value)) return value.flatMap((item, n) => nulCharacters(item, [...path, n]));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => [
      ...(key.includes('\u0000') ? [{ path: at([...path, key]), message: 'A name cannot hold a NUL character.' }] : []),
      ...nulCharacters(item, [...path, key]),
    ]);
  }
  return [];
}

export const INTEGER_MIN = -2_147_483_648;
export const INTEGER_MAX = 2_147_483_647;

export const BIG_INTEGER_FORMAT = 'int64';

export function wholeNumber(bounds: { min?: number; max?: number } = {}): z.ZodNumber {
  const min = bounds.min ?? INTEGER_MIN;
  const max = bounds.max ?? INTEGER_MAX;
  if (min < INTEGER_MIN || max > INTEGER_MAX) throw new Error('wholeNumber() stays inside the integer range; use bigWholeNumber() for a bigint column');
  return z.number().int().min(min).max(max);
}

export function bigWholeNumber(bounds: { min?: number; max?: number } = {}): z.ZodNumber {
  return z
    .number()
    .int()
    .min(bounds.min ?? Number.MIN_SAFE_INTEGER)
    .max(bounds.max ?? Number.MAX_SAFE_INTEGER)
    .meta({ format: BIG_INTEGER_FORMAT });
}

export function queryBoolean(): z.ZodBoolean {
  return z.boolean();
}

type Def = { type: string } & Record<string, unknown>;
const defOf = (schema: unknown): Def | null => {
  const zod = (schema as { _zod?: { def?: Def } } | null)?._zod;
  return zod?.def ?? null;
};

function booleanFields(schema: object): string[] {
  const shape = (defOf(schema)?.['shape'] ?? {}) as Record<string, unknown>;
  const isBoolean = (node: unknown): boolean => {
    const def = defOf(node);
    if (!def) return false;
    if (def.type === 'boolean') return true;
    return def['innerType'] !== undefined && isBoolean(def['innerType']);
  };
  return Object.entries(shape)
    .filter(([, node]) => isBoolean(node))
    .map(([key]) => key);
}

const booleansOf = new WeakMap<object, string[]>();

const OFFSET_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?[+-]\d{2}:\d{2}$/;

export function instantsInUtc(value: unknown): unknown {
  if (typeof value === 'string') {
    const match = OFFSET_INSTANT.exec(value);
    const at = match === null ? Number.NaN : Date.parse(value);
    if (match === null || Number.isNaN(at)) return value;
    const utc = new Date(at).toISOString();
    return match[2] !== undefined ? utc : utc.replace(/\.\d{3}Z$/, 'Z');
  }
  if (Array.isArray(value)) return value.map(instantsInUtc);
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, instantsInUtc(field)]));
  }
  return value;
}

export function withBooleansRead(schema: object, raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  let fields = booleansOf.get(schema);
  if (!fields) booleansOf.set(schema, (fields = booleanFields(schema)));
  let out: Record<string, unknown> | null = null;
  for (const field of fields) {
    const value = (raw as Record<string, unknown>)[field];
    if (typeof value !== 'string') continue;
    const read = value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : undefined;
    if (read === undefined) continue;
    out ??= { ...(raw as Record<string, unknown>) };
    out[field] = read;
  }
  return out ?? raw;
}

export function namesPartOf(name: string): boolean {
  return /^x?partof$/.test(name.toLowerCase().replace(/[^a-z]/g, ''));
}

export const PART_OF_REFUSED = 'partOf is set by the platform only, never by a caller.';

type WalkDef = { type?: string; shape?: Record<string, object>; catchall?: object; innerType?: object; in?: object; element?: object; valueType?: object; options?: object[]; left?: object; right?: object; items?: object[]; getter?: () => object };
const walkDef = (schema: object): WalkDef => {
  const def: WalkDef | null = defOf(schema);
  return def ?? {};
};

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const was = row[j] ?? 0;
      row[j] = Math.min(was + 1, (row[j - 1] ?? 0) + 1, last + (a[i - 1]?.toLowerCase() === b[j - 1]?.toLowerCase() ? 0 : 1));
      last = was;
    }
  }
  return row[b.length] ?? 0;
}

function closest(name: string, known: readonly string[]): string | null {
  const lower = name.toLowerCase();
  const ranked = known
    .map((k) => ({ k, d: k.toLowerCase().includes(lower) || lower.includes(k.toLowerCase()) ? Math.min(1, distance(name, k)) : distance(name, k) }))
    .sort((a, b) => a.d - b.d);
  const best = ranked[0];
  return best && best.d <= Math.max(2, Math.floor(name.length / 3)) ? best.k : null;
}

const TAKES = 'Not a field it takes. It takes ';
const MERGED_SHAPES = 3;

export function unknownFields(schema: object, raw: unknown, path: readonly (string | number)[] = []): FieldProblem[] {
  const def = walkDef(schema);
  const at = (key: string | number) => [...path, key];
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'catch':
    case 'nonoptional':
      return def.innerType ? unknownFields(def.innerType, raw, path) : [];
    case 'pipe':
      return def.in ? unknownFields(def.in, raw, path) : [];
    case 'lazy':
      return def.getter ? unknownFields(def.getter(), raw, path) : [];
    case 'array':
      return Array.isArray(raw) && def.element ? raw.flatMap((item, i) => unknownFields(def.element as object, item, at(i))) : [];
    case 'tuple':
      return Array.isArray(raw) && def.items ? raw.flatMap((item, i) => (def.items?.[i] ? unknownFields(def.items[i], item, at(i)) : [])) : [];
    case 'record':
      return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && def.valueType ? Object.entries(raw).flatMap(([k, v]) => unknownFields(def.valueType as object, v, at(k))) : [];
    case 'union': {
      const results: FieldProblem[][] = [];
      for (const option of def.options ?? []) {
        const problems = unknownFields(option, raw, path);
        if (problems.length === 0) return [];
        results.push(problems);
      }
      const fewest = results.reduce((least, r) => Math.min(least, r.length), Number.POSITIVE_INFINITY);
      const tied = results.filter((r) => r.length === fewest);
      const [first] = tied;
      if (first === undefined) return [];
      const samePaths = tied.every((r) => r.every((p, i) => p.path === first[i]?.path));
      if (tied.length === 1 || tied.length > MERGED_SHAPES || !samePaths) return first;
      return first.map((problem, i) => {
        const said = tied.map((r) => r[i]?.message ?? '');
        const meant = tied.map((r) => r[i]).find((p) => p !== undefined && !p.message.startsWith(TAKES));
        if (meant) return meant;
        const lists = [...new Set(said.map((m) => m.slice(TAKES.length).replace(/\.$/, '')))];
        return { path: problem.path, message: `${TAKES}${lists.join('; or ')}.` };
      });
    }
    case 'intersection': {
      const left = def.left ? unknownFields(def.left, raw, path) : [];
      const right = def.right ? new Set(unknownFields(def.right, raw, path).map((p) => p.path)) : new Set<string>();
      return left.filter((p) => right.has(p.path));
    }
    case 'object': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const shape = def.shape ?? {};
      const open = def.catchall !== undefined && walkDef(def.catchall).type !== 'never';
      const known = Object.keys(shape);
      const out: FieldProblem[] = [];
      for (const [key, value] of Object.entries(raw)) {
        if (value === undefined) continue;
        const field = shape[key];
        if (field) for (const problem of unknownFields(field, value, at(key))) out.push(problem);
        else if (!open) {
          const meant = closest(key, known);
          out.push({ path: at(key).join('.'), message: meant ? `Not a field it takes: did you mean ${meant}?` : `${TAKES}${known.length ? known.join(', ') : 'no fields'}.` });
        }
      }
      return out;
    }
    default:
      return [];
  }
}

const INTERNAL = new WeakMap<object, readonly string[]>();

export function internalField<S extends z.ZodType>(schema: S, via: readonly [string, ...string[]]): S {
  const said = `Set only inside ${via.join(' or ')}; refused from any other caller.`;
  const marked = platformField(schema.describe(schema.description === undefined ? said : `${schema.description} ${said}`));
  INTERNAL.set(marked, via);
  return marked;
}

export interface InternalField {
  path: readonly string[];
  via: readonly string[];
}

const internalOf = new WeakMap<object, readonly InternalField[]>();

export function internalFieldsOf(input: object): readonly InternalField[] {
  let found = internalOf.get(input);
  if (found === undefined) internalOf.set(input, (found = internalUnder(input, [])));
  return found;
}

function internalUnder(schema: object, path: readonly string[]): InternalField[] {
  let at: object | undefined = schema;
  for (let n = 0; at !== undefined && n < 10; n++) {
    const via = INTERNAL.get(at);
    if (via !== undefined) return path.length === 0 ? [] : [{ path, via }];
    const def = walkDef(at);
    if (def.type === 'object') return Object.entries(def.shape ?? {}).flatMap(([key, field]) => internalUnder(field, [...path, key]));
    if (def.type === 'array') return def.element ? internalUnder(def.element, [...path, '*']) : [];
    if (def.type === 'union') return (def.options ?? []).flatMap((option) => internalUnder(option, path)).filter((f, i, all) => all.findIndex((g) => g.path.join('.') === f.path.join('.')) === i);
    at = def.innerType;
  }
  return [];
}

function givenAt(raw: unknown, path: readonly string[], at: readonly (string | number)[] = []): string[] {
  if (raw === undefined) return [];
  const [key, ...rest] = path;
  if (key === undefined) return [at.join('.')];
  if (key === '*') return Array.isArray(raw) ? raw.flatMap((item, i) => givenAt(item, rest, [...at, i])) : [];
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? givenAt((raw as Record<string, unknown>)[key], rest, [...at, key]) : [];
}

export function internalGiven(input: object, raw: unknown, ours: (via: readonly string[]) => boolean): FieldProblem | null {
  for (const field of internalFieldsOf(input)) {
    const [path] = givenAt(raw, field.path);
    if (path === undefined || ours(field.via)) continue;
    return { path, message: `${path} is set only inside ${field.via.join(' or ')}: leave it out.` };
  }
  return null;
}

export function withoutInternal(schema: JsonSchema, input: object): JsonSchema {
  return internalFieldsOf(input).reduce((out, field) => withoutPath(out, field.path), schema);
}

function withoutPath(schema: JsonSchema, path: readonly string[]): JsonSchema {
  const [key, ...rest] = path;
  if (key === undefined) return schema;
  const shapes = Object.fromEntries((['anyOf', 'oneOf'] as const).flatMap((k) => (Array.isArray(schema[k]) ? [[k, (schema[k] as JsonSchema[]).map((one) => withoutPath(one, path))]] : [])));
  const items = schema['items'];
  if (key === '*') return { ...schema, ...shapes, ...(items !== null && typeof items === 'object' && !Array.isArray(items) ? { items: withoutPath(items as JsonSchema, rest) } : {}) };
  const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
  const field = properties[key];
  if (field === undefined) return { ...schema, ...shapes };
  return rest.length === 0 ? withoutFields(schema, new Set([key])) : { ...schema, properties: { ...properties, [key]: withoutPath(field, rest) } };
}
