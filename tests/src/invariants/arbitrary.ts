// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inputJsonSchema, type AnyTool, type JsonSchema } from '@mados/tools';
import fc from 'fast-check';

const MAX_EXTRA_LENGTH = 24;
const MAX_MAGNITUDE = 1_000_000;
const MAX_EXTRA_ITEMS = 4;
const MAX_REF_DEPTH = 2;
const HARD_REF_DEPTH = MAX_REF_DEPTH + 3;

const TIME_ZONES = ['UTC', 'Europe/London', 'Europe/Madrid', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'Australia/Sydney', 'Asia/Kolkata'] as const;
const TIME_ZONE_KEYS = new Set(['timeZone', 'timezone', 'zone']);

const repeatRule: fc.Arbitrary<string> = fc.oneof(
  fc.integer({ min: 1, max: 7 }).map((n) => `FREQ=DAILY;INTERVAL=${n}`),
  fc.subarray(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], { minLength: 1 }).chain((days) => fc.integer({ min: 1, max: 4 }).map((n) => `FREQ=WEEKLY;INTERVAL=${n};BYDAY=${days.join(',')}`)),
  fc.integer({ min: 1, max: 28 }).map((day) => `FREQ=MONTHLY;BYMONTHDAY=${day}`),
  fc.constant('FREQ=YEARLY'),
);
const recurs = (schema: unknown): boolean => JSON.stringify(schema).includes('$ref');

export const SHARED_FIELDS = ['ownerId', 'followerIds', 'tags', 'createdAt'] as const;

let named = 0;

export const knownRecords: string[] = [];

export const knownUsers: string[] = [];

const USER_KEYS = new Set(['userId', 'userIds', 'ownerId', 'assigneeId', 'assigneeIds', 'mentionIds', 'followerIds']);

function num(schema: JsonSchema, key: string): number | undefined {
  const value = schema[key];
  return typeof value === 'number' ? value : undefined;
}

function stringArbitrary(schema: JsonSchema): fc.Arbitrary<string> {
  const minLength = num(schema, 'minLength') ?? 0;
  const maxLength = Math.min(num(schema, 'maxLength') ?? minLength + MAX_EXTRA_LENGTH, minLength + MAX_EXTRA_LENGTH);
  switch (schema['format']) {
    case 'uuid':
      return fc.uuid({ version: 7 });
    case 'date-time':
      return fc
        .date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2099-12-31T23:59:59Z'), noInvalidDate: true })
        .map((date) => date.toISOString());
    case 'date':
      return fc
        .date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2099-12-31T00:00:00Z'), noInvalidDate: true })
        .map((date) => date.toISOString().slice(0, 10));
    case 'email':
      return fc.emailAddress();
    case 'hostname':
      return fc.domain({ size: 'small' }).map((d) => d.toLowerCase()).filter((d) => d.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d));
    case 'uri':
    case 'url':
      return fc.webUrl();
    default:
      break;
  }
  const pattern = schema['pattern'];
  if (typeof pattern === 'string') {
    return fc.stringMatching(new RegExp(pattern), { maxLength: Math.max(maxLength, 1) });
  }
  const declared = num(schema, 'maxLength');
  if (declared === undefined) return fc.string({ minLength, maxLength, unit: 'grapheme' });
  return fc.array(fc.string({ minLength: 1, maxLength: 1, unit: 'grapheme' }), { minLength, maxLength }).map((graphemes) => fitted(graphemes, minLength, declared));
}

function fitted(graphemes: readonly string[], minLength: number, declared: number): string {
  let text = '';
  for (const grapheme of graphemes) if (text.length + grapheme.length <= declared) text += grapheme;
  return text.length >= minLength ? text : text.padEnd(Math.min(minLength, declared), 'a');
}

function numberArbitrary(schema: JsonSchema, integer: boolean): fc.Arbitrary<number> {
  const exclusiveMin = num(schema, 'exclusiveMinimum');
  const exclusiveMax = num(schema, 'exclusiveMaximum');
  const low = num(schema, 'minimum') ?? (exclusiveMin === undefined ? -MAX_MAGNITUDE : exclusiveMin + (integer ? 1 : Number.EPSILON));
  const high = num(schema, 'maximum') ?? (exclusiveMax === undefined ? MAX_MAGNITUDE : exclusiveMax - (integer ? 1 : Number.EPSILON));
  const min = Math.max(low, Math.min(-MAX_MAGNITUDE, high));
  const max = Math.min(high, Math.max(MAX_MAGNITUDE, low));
  if (integer) return fc.integer({ min: Math.ceil(min), max: Math.floor(max) });
  return fc.double({ min, max, noNaN: true, noDefaultInfinity: true });
}

const members = (schema: JsonSchema): JsonSchema[] | null => {
  const found = schema['anyOf'] ?? schema['oneOf'];
  return Array.isArray(found) ? (found as JsonSchema[]) : null;
};

const isUuid = (schema: JsonSchema | undefined): boolean => schema !== undefined && schema['type'] === 'string' && schema['format'] === 'uuid';

function holdsUuid(schema: JsonSchema): boolean {
  if (isUuid(schema)) return true;
  return JSON.stringify(schema).includes('"format":"uuid"');
}

function isRecordKind(schema: JsonSchema): boolean {
  const options = members(schema);
  if (!options) return false;
  const kinds = options.flatMap((option) => (Array.isArray(option['enum']) ? (option['enum'] as unknown[]) : []));
  return kinds.includes('contact') && options.some((option) => typeof option['pattern'] === 'string' && option['pattern'].startsWith('^custom:'));
}

function recordKindArbitrary(schema: JsonSchema): fc.Arbitrary<string> {
  const kinds = (members(schema) ?? []).flatMap((option) => (Array.isArray(option['enum']) ? (option['enum'] as string[]) : []));
  const others = kinds.filter((kind) => kind !== 'contact');
  return fc.oneof(
    { arbitrary: fc.constant('contact'), weight: 8 },
    ...(others.length ? [{ arbitrary: fc.constantFrom(...others), weight: 1 }] : []),
    { arbitrary: fc.uuid({ version: 4 }).map((id) => `custom:${id}`), weight: 1 },
  );
}

function isCondition(schema: JsonSchema): boolean {
  const properties = schema['properties'] as Record<string, JsonSchema> | undefined;
  return schema['type'] === 'object' && properties !== undefined && 'field' in properties && 'op' in properties;
}

function conditionArbitrary(schema: JsonSchema): fc.Arbitrary<Record<string, unknown>> {
  const ops = new Set(((schema['properties'] as Record<string, JsonSchema>)['op']?.['enum'] ?? []) as string[]);
  const has = (op: string) => ops.size === 0 || ops.has(op);
  const word = fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/);
  const choices: fc.Arbitrary<Record<string, unknown>>[] = [];
  const presence = (field: string) => ['empty', 'not_empty'].filter(has).map((op) => fc.constant({ field, op }));
  for (const field of ['ownerId', 'followerIds', 'tags']) choices.push(...presence(field));
  if (has('is')) choices.push(word.map((value) => ({ field: 'tags', op: 'is', value })));
  if (has('is_not')) choices.push(word.map((value) => ({ field: 'tags', op: 'is_not', value })));
  if (has('contains')) choices.push(word.map((value) => ({ field: 'tags', op: 'contains', value })));
  if (has('starts_with')) choices.push(word.map((value) => ({ field: 'tags', op: 'starts_with', value })));
  const date = fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2099-12-31T00:00:00Z'), noInvalidDate: true }).map((d) => d.toISOString());
  if (has('after')) choices.push(date.map((value) => ({ field: 'createdAt', op: 'after', value })));
  if (has('before')) choices.push(date.map((value) => ({ field: 'createdAt', op: 'before', value })));
  if (has('in_last_days')) choices.push(fc.integer({ min: 1, max: 365 }).map((value) => ({ field: 'createdAt', op: 'in_last_days', value })));
  if (has('not_empty')) choices.push(fc.constant({ field: 'createdAt', op: 'not_empty' }));
  return fc.oneof(...choices);
}

const fieldName = fc.constantFrom(...SHARED_FIELDS);

interface Walk {
  defs: Record<string, JsonSchema>;
  depth: number;
  key: string | null;
  nested: boolean;
  words: ReadonlyMap<string, readonly string[]>;
  unique: ReadonlySet<string>;
}

function wordsOf(examples: readonly unknown[]): Map<string, string[]> {
  const words = new Map<string, Set<string>>();
  const visit = (value: unknown, key: string | null) => {
    if (typeof value === 'string' && key !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value)) {
      const set = words.get(key) ?? new Set<string>();
      set.add(value);
      words.set(key, set);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  for (const example of examples) visit(example, null);
  return new Map([...words].map(([key, set]) => [key, [...set]]));
}

function walkArbitrary(schema: JsonSchema, walk: Walk): fc.Arbitrary<unknown> {
  const ref = schema['$ref'];
  if (typeof ref === 'string') {
    const target = walk.defs[ref.replace(/^#\/\$defs\//, '')];
    if (!target || walk.depth >= HARD_REF_DEPTH) return fc.constant(null);
    return walkArbitrary(target, { ...walk, depth: walk.depth + 1 });
  }
  if (isRecordKind(schema)) return recordKindArbitrary(schema);
  if (isCondition(schema)) return conditionArbitrary(schema);
  const options = members(schema);
  if (options) {
    const usable = walk.depth >= MAX_REF_DEPTH ? options.filter((option) => !JSON.stringify(option).includes('$ref')) : options;
    return fc.oneof(...(usable.length ? usable : options).map((option) => ({ arbitrary: walkArbitrary(option, walk), weight: option['type'] === 'null' ? 1 : 3 })));
  }
  if ('const' in schema) return fc.constant(schema['const']);
  const values = schema['enum'];
  if (Array.isArray(values)) return fc.constantFrom(...(values as unknown[]));
  const type = schema['type'];
  if (Array.isArray(type)) return fc.oneof(...(type as string[]).map((member) => walkArbitrary({ ...schema, type: member }, walk)));
  switch (type) {
    case 'string':
      if (walk.key === 'field' || walk.key === 'columns') return fieldName;
      if (walk.key !== null && TIME_ZONE_KEYS.has(walk.key) && schema['format'] === undefined && schema['pattern'] === undefined) return fc.constantFrom(...TIME_ZONES);
      if (typeof schema['pattern'] === 'string' && schema['pattern'].startsWith('^FREQ=')) return repeatRule.filter((rule) => new RegExp(schema['pattern'] as string).test(rule));
      if (walk.key === 'tags') return fc.stringMatching(/^[a-z]{2,8}$/).map((tag) => `${tag}-${++named}`);
      if (walk.key !== null && !walk.nested && walk.unique.has(walk.key) && schema['format'] === undefined && schema['pattern'] === undefined) {
        const known = walk.words.get(walk.key) ?? [];
        const base = known.length > 0 ? fc.oneof({ arbitrary: fc.constantFrom(...known), weight: 3 }, { arbitrary: fc.stringMatching(/^[A-Z][A-Z0-9]{2,7}$/), weight: 1 }) : fc.stringMatching(/^[A-Z][A-Z0-9]{2,7}$/);
        return base.map((word) => freshValue(walk.key ?? '', word, num(schema, 'maxLength')));
      }
      if (walk.key !== null && USER_KEYS.has(walk.key) && isUuid(schema) && knownUsers.length > 0) return fc.constantFrom(...knownUsers);
      if ((walk.key === 'name' || walk.key === 'otherName' || walk.key === 'title') && schema['pattern'] === undefined && schema['format'] === undefined) {
        const most = num(schema, 'maxLength') ?? Infinity;
        const named_ = fc.stringMatching(/^[A-Z][a-z]{2,9}$/).map((name) => {
          const n = `${++named}`;
          return `${name} ${n}`.length <= most ? `${name} ${n}` : `${name.slice(0, Math.max(most - n.length - 1, 1))} ${n}`;
        });
        return fc.oneof({ arbitrary: named_, weight: 3 }, { arbitrary: stringArbitrary(schema), weight: 1 });
      }
      if (walk.nested && (walk.key === 'ids' || walk.key === 'recordIds') && isUuid(schema)) {
        return fc.oneof(
          { arbitrary: fc.nat().map((n) => knownRecords[n % Math.max(knownRecords.length, 1)] ?? '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'), weight: 4 },
          { arbitrary: fc.uuid({ version: 7 }), weight: 1 },
        );
      }
      {
        const known = walk.key === null || schema['format'] !== undefined || schema['pattern'] !== undefined ? undefined : walk.words.get(walk.key);
        if (known && known.length > 0) return fc.oneof({ arbitrary: fc.constantFrom(...known), weight: 3 }, { arbitrary: stringArbitrary(schema), weight: 1 });
      }
      return stringArbitrary(schema);
    case 'integer':
      return numberArbitrary(schema, true);
    case 'number':
      return numberArbitrary(schema, false);
    case 'boolean':
      return fc.boolean();
    case 'null':
      return fc.constant(null);
    case 'array': {
      const items = schema['items'];
      const prefix = schema['prefixItems'];
      if (Array.isArray(prefix)) {
        const places = (prefix as JsonSchema[]).map((place) => walkArbitrary(place, walk));
        const room = Math.min(num(schema, 'maxItems') ?? places.length + MAX_EXTRA_ITEMS, places.length + MAX_EXTRA_ITEMS) - places.length;
        if (items === false || items === undefined || room <= 0 || typeof items !== 'object') return fc.tuple(...places);
        return fc.tuple(fc.tuple(...places), fc.array(walkArbitrary(items as JsonSchema, walk), { maxLength: room })).map(([head, tail]) => [...head, ...tail]);
      }
      const recursive = items !== undefined && recurs(items);
      const minLength = num(schema, 'minItems') ?? 0;
      const cap = recursive && walk.depth >= MAX_REF_DEPTH ? minLength : minLength + MAX_EXTRA_ITEMS;
      const maxLength = Math.min(num(schema, 'maxItems') ?? cap, cap);
      if (maxLength === 0) return fc.constant([]);
      const item = items && typeof items === 'object' ? walkArbitrary(items as JsonSchema, walk) : fc.string();
      return schema['uniqueItems'] === true
        ? fc.uniqueArray(item, { minLength, maxLength, selector: (value) => JSON.stringify(value) })
        : fc.array(item, { minLength, maxLength });
    }
    case 'object': {
      const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
      const required = new Set((schema['required'] ?? []) as string[]);
      const kept = Object.entries(properties)
        .filter(([key, value]) => required.has(key) || !holdsUuid(value) || (USER_KEYS.has(key) && knownUsers.length > 0))
        .filter(([key, value]) => required.has(key) || walk.depth < MAX_REF_DEPTH || !recurs(value));
      const model = Object.fromEntries(kept.map(([key, value]) => [key, walkArbitrary(value, { ...walk, key, nested: walk.key !== null || walk.nested })]));
      return fc.record(model, { requiredKeys: kept.map(([key]) => key).filter((key) => required.has(key)) });
    }
    default:
      return fc.oneof(fc.string(), fc.integer(), fc.boolean());
  }
}

export function arbitraryFor(schema: JsonSchema, examples: readonly unknown[] = [], unique: ReadonlySet<string> = new Set()): fc.Arbitrary<unknown> {
  return walkArbitrary(schema, { defs: (schema['$defs'] ?? {}) as Record<string, JsonSchema>, depth: 0, key: null, nested: false, words: wordsOf(examples), unique });
}

function fresh(word: string, most: number | undefined): string {
  const n = `${++named}`;
  return most === undefined || word.length + n.length <= most ? `${word}${n}` : `${word.slice(0, Math.max(most - n.length, 1))}${n}`;
}

const UNIQUE_KEYS = ['code', 'domain'] as const;

function freshValue(key: string, word: string, most: number | undefined): string {
  if (key !== 'domain' || !word.includes('.')) return fresh(word, most);
  const [first = '', ...rest] = word.split('.');
  return [`${first}${++named}`, ...rest].join('.');
}

function uniqueKeys(tool: AnyTool): Set<string> {
  if (!makesByName(tool)) return new Set();
  const input = Object.keys(inputJsonSchema(tool)['properties'] ?? {});
  const output = new Set(outputFields(tool));
  return new Set(UNIQUE_KEYS.filter((key) => input.includes(key) && output.has(key)));
}

const NAME_KEYS = new Set(['name', 'singular', 'plural']);

export function withKnownRecords(value: unknown, key: string | null = null, nested = false, renew = true): unknown {
  if (renew && key !== null && NAME_KEYS.has(key) && !nested && typeof value === 'string') return /^[a-z0-9_]+$/.test(value) ? `${value}_${++named}` : `${value} ${++named}`;
  if (key !== null && USER_KEYS.has(key) && typeof value === 'string' && knownUsers.length > 0) return knownUsers[0];
  if (Array.isArray(value)) {
    if (nested && (key === 'ids' || key === 'recordIds') && knownRecords.length > 0) return value.map((_, i) => knownRecords[i % knownRecords.length]);
    return value.map((item) => withKnownRecords(item, key, nested, renew));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withKnownRecords(v, k, key !== null || nested, renew)]));
  }
  return value;
}

export function examplesOf(tool: AnyTool): Record<string, unknown>[] {
  return tool.examples.map((example) => withKnownRecords(example, null, false, makesByName(tool)) as Record<string, unknown>);
}

function makesByName(tool: AnyTool): boolean {
  return tool.permission.action !== 'view';
}

const REJECTS_AT_MOST = 1_000;

export function inputArbitrary(tool: AnyTool): fc.Arbitrary<Record<string, unknown>> {
  let rejected = 0;
  const unique = uniqueKeys(tool);
  const random = arbitraryFor(inputJsonSchema(tool), tool.examples, unique).filter((value) => {
    if (tool.input.safeParse(value).success) {
      rejected = 0;
      return true;
    }
    rejected++;
    if (rejected >= REJECTS_AT_MOST) {
      rejected = 0;
      throw new Error(`${tool.name}: ${REJECTS_AT_MOST} random inputs in a row did not fit its input schema, so the walk in tests/src/invariants/arbitrary.ts does not build some part of it; teach walkArbitrary that shape.`);
    }
    return false;
  });
  const examples = tool.examples.map((example) =>
    fc.constant(null).map(() => {
      const known = withKnownRecords(example, null, false, makesByName(tool));
      const made = known !== null && typeof known === 'object' && !Array.isArray(known)
        ? Object.fromEntries(Object.entries(known).map(([k, v]) => [k, unique.has(k) && typeof v === 'string' ? freshValue(k, v, undefined) : v]))
        : known;
      return tool.input.safeParse(made).success ? made : example;
    }),
  );
  return fc.oneof({ arbitrary: random, weight: 3 }, ...examples.map((arbitrary) => ({ arbitrary, weight: 1 }))) as fc.Arbitrary<
    Record<string, unknown>
  >;
}

function namesOne(property: JsonSchema): boolean {
  if (isUuid(property)) return true;
  const options = members(property);
  if (options === null || !options.some(isUuid)) return false;
  const rest = options.filter((option) => !isUuid(option));
  return rest.length > 0 && rest.every((option) => option['type'] === 'null' || Array.isArray(option['enum']) || 'const' in option);
}

export function referenceFields(tool: AnyTool): string[] {
  const schema = inputJsonSchema(tool);
  const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
  const required = new Set((schema['required'] ?? []) as string[]);
  return Object.entries(properties)
    .filter(([key, property]) => required.has(key) && namesOne(property) && !dueEventOwnId(properties, key))
    .map(([key]) => key)
    .sort();
}

function dueEventOwnId(properties: Record<string, JsonSchema>, key: string): boolean {
  return (key === 'eventId' || key === 'activityId') && 'type' in properties && 'occurredAt' in properties;
}

export function optionalReferenceFields(tool: AnyTool): string[] {
  const schema = inputJsonSchema(tool);
  const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
  const required = new Set((schema['required'] ?? []) as string[]);
  return Object.entries(properties)
    .filter(([key, property]) => !required.has(key) && namesOne(property))
    .map(([key]) => key)
    .sort();
}

export function referenceListFields(tool: AnyTool): string[] {
  const schema = inputJsonSchema(tool);
  const properties = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
  const required = new Set((schema['required'] ?? []) as string[]);
  return Object.entries(properties)
    .filter(([key, property]) => required.has(key) && property['type'] === 'array' && isUuid(property['items'] as JsonSchema | undefined))
    .map(([key]) => key)
    .sort();
}

export function outputFields(tool: AnyTool): string[] {
  return Object.keys(tool.output.shape).sort();
}

export function requiredInputFields(tool: AnyTool): string[] {
  const schema = inputJsonSchema(tool);
  return ((schema['required'] ?? []) as string[]).slice().sort();
}
