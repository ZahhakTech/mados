// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { allows, builtInRole } from '@mados/roles';
import type { AnyTool, Registry } from '@mados/tools';
import * as z from 'zod';
import { optionalReferenceFields, outputFields, referenceFields, referenceListFields, requiredInputFields } from './arbitrary.ts';

export interface Catalog {
  readonly tools: readonly AnyTool[];
  get(name: string): AnyTool | undefined;
  readonly recordProducer: string | null;
  readonly declared: readonly string[];
  readonly owners: Readonly<Record<string, readonly string[]>>;
}

export function catalog(
  registry: Pick<Registry, 'tools' | 'get'>,
  recordProducer: string | null,
  declared: readonly string[] = [],
  owners: Readonly<Record<string, readonly string[]>> = {},
): Catalog {
  return { tools: registry.tools, get: (name) => registry.get(name), recordProducer, declared, owners };
}

export type Maker =
  | { kind: 'tool'; tool: AnyTool; take: string; needs: Record<string, Maker> }
  | { kind: 'user' }
  | { kind: 'account' }
  | { kind: 'entry'; via: { tool: AnyTool; needs: Record<string, Maker> } }
  | { kind: 'listed'; list: AnyTool; field: string; twice: AnyTool }
  | { kind: 'declared'; name: string };

export interface Observer {
  reader: { tool: AnyTool; input: Record<string, string> } | null;
  records: { tool: AnyTool; fields: string[] } | null;
  tables: string[];
}

export interface ToolPlan {
  tool: AnyTool;
  group: string;
  references: string[];
  referenceLists: string[];
  producer: AnyTool | null;
  producerNeeds: Record<string, Maker>;
  makers: Record<string, Maker>;
  filer: AnyTool | null;
  reader: AnyTool | null;
  observer: Observer;
  undo: AnyTool | null;
  place: 'sub-account' | 'account';
  stateChangers: AnyTool[];
  optional: Record<string, Maker>;
  produces: string | null;
  returns: string | null;
  setup: string | null;
  producerSetup: string | null;
}

export const SETUP = 'setup';
export const PRODUCER_SETUP = 'producer-setup';

export function groupOf(tool: AnyTool): string {
  return tool.name.split('.').slice(0, -1).join('.');
}

const covers = (fields: readonly string[], needed: readonly string[]) => needed.every((field) => fields.includes(field));

export const listOf = (field: string) => (field === 'id' ? 'ids' : field.endsWith('Id') ? `${field}s` : field);

function needsAPerson(tool: AnyTool, place: ToolPlan['place']): boolean {
  return (
    (tool.sensitive !== false || tool.spends !== false) &&
    tool.principals.includes('connected-assistant') &&
    (tool.exposure === 'all' || !tool.exposure.closedTo.includes('mcp')) &&
    (tool.scope === 'either' || tool.scope === place) &&
    referenceFields(tool).length === 0
  );
}

const USER_STEMS = new Set(['user', 'owner', 'assignee', 'mention', 'follower', 'sponsor']);
const MAX_DEPTH = 4;

const allReferences = (tool: AnyTool) => [...referenceFields(tool), ...referenceListFields(tool)];

function stemOf(field: string): string | null {
  if (field === 'id' || field === 'ids') return null;
  const match = /^(.+?)Ids?$/.exec(field);
  return match?.[1] ?? null;
}

function namesOfGroup(group: string): string[] {
  const last = group.split('.').at(-1) ?? '';
  const word = last.split('-').at(-1) ?? last;
  const singular = (s: string) => s.replace(/s$/, '');
  const camel = singular(last).replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  return [...new Set([camel, singular(word)])];
}

function takeOf(tool: AnyTool): string | null {
  if (outputFields(tool).includes('id')) return 'id';
  for (const name of namesOfGroup(groupOf(tool))) {
    let schema: unknown = tool.output.shape[name];
    while (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) schema = schema.unwrap();
    if (schema instanceof z.ZodObject && 'id' in schema.shape) return `${name}.id`;
  }
  return null;
}

function madeObject(tool: AnyTool): { key: string | null; fields: string[] } {
  const take = takeOf(tool);
  if (take === null || take === 'id') return { key: null, fields: outputFields(tool) };
  const key = take.slice(0, -'.id'.length);
  let schema: unknown = tool.output.shape[key];
  while (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) schema = schema.unwrap();
  return { key, fields: schema instanceof z.ZodObject ? Object.keys(schema.shape).sort() : [] };
}

export function placeReader(registry: Pick<Catalog, 'tools'>, write: AnyTool): AnyTool | null {
  const rank = (reader: AnyTool) => (reader.name.split('.').at(-1) === 'get' ? 0 : reader.name.split('.').at(-1) === 'list' ? 1 : 2);
  return (
    registry.tools
      .filter((other) => other.actionClass === 'read' && !makesOnRead(other) && groupOf(other) === groupOf(write) && requiredInputFields(other).length === 0)
      .sort((a, b) => rank(a) - rank(b))[0] ?? null
  );
}

export function valueAt(data: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined), data);
}

function sharedPrefix(a: string, b: string): number {
  const x = a.split('.');
  const y = b.split('.');
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

const writes = (tool: AnyTool) => tool.actionClass !== 'read';

const ownerMayCall = (tool: AnyTool) => tool.nestedIn === undefined && tool.principals.includes('user') && allows(builtInRole('owner'), tool.permission.module, tool.permission.action);

const callableWrite = (tool: AnyTool) => writes(tool) && ownerMayCall(tool);

function namesItsOwnObject(tool: AnyTool): boolean {
  const names = namesOfGroup(groupOf(tool));
  return allReferences(tool).some((field) => {
    const stem = stemOf(field);
    return stem === null || names.includes(stem);
  });
}
const createFirst = (a: AnyTool, b: AnyTool) => Number(b.permission.action === 'create') - Number(a.permission.action === 'create');

export function recordProducer(registry: Catalog): AnyTool | null {
  if (registry.recordProducer === null) return null;
  const tool = registry.get(registry.recordProducer);
  if (!tool) return null;
  const fits = writes(tool) && tool.permission.action === 'create' && allReferences(tool).length === 0 && tool.tables.includes('records') && outputFields(tool).includes('id');
  if (!fits) {
    throw new Error(`${tool.name}, declared as the Record producer, must be a create tool that needs no reference, writes "records" and returns an id`);
  }
  return tool;
}

export function recordReader(registry: Catalog): AnyTool | null {
  const producer = recordProducer(registry);
  if (!producer) return null;
  return registry.tools.find((tool) => tool.actionClass === 'read' && groupOf(tool) === groupOf(producer) && covers(['id'], requiredInputFields(tool)) && requiredInputFields(tool).length === 1) ?? null;
}

export function undoTool(registry: Pick<Catalog, 'tools'>): AnyTool | null {
  const named = (tool: AnyTool) => registry.tools.filter((other) => 'tool' in other.undo && other.undo.tool === tool.name).length;
  const own = registry.tools.filter((tool) => 'tool' in tool.undo && tool.undo.tool === tool.name);
  return own.sort((a, b) => named(b) - named(a))[0] ?? null;
}

function makersFor(registry: Catalog, tool: AnyTool, depth: number, fields: readonly string[] = allReferences(tool)): Record<string, Maker> | null {
  const out: Record<string, Maker> = {};
  for (const field of fields) {
    const maker = makerFor(registry, tool, field, depth);
    if (!maker) return null;
    out[field] = maker;
  }
  return out;
}

function toolMaker(registry: Catalog, candidate: AnyTool, take: string, depth: number): Maker | null {
  if (depth >= MAX_DEPTH) return null;
  const needs = makersFor(registry, candidate, depth + 1);
  return needs ? { kind: 'tool', tool: candidate, take, needs } : null;
}

function declaredFor(registry: Catalog, group: string, stem: string | null): string | null {
  const names = stem === null ? namesOfGroup(group) : [stem];
  for (const name of names) {
    const scopeOf = (declared: string) => declared.slice(0, declared.indexOf(':'));
    const scoped = registry.declared
      .filter((declared) => {
        const at = declared.indexOf(':');
        return at !== -1 && declared.slice(at + 1) === name && within(group, declared.slice(0, at));
      })
      .sort((a, b) => (scopeOf(a) === '*' ? -1 : scopeOf(a).length) - (scopeOf(b) === '*' ? -1 : scopeOf(b).length))
      .at(-1);
    if (scoped !== undefined) return scoped;
    const owners = registry.owners[name];
    if (registry.declared.includes(name) && (owners === undefined || owners.some((namespace) => within(group, namespace)))) return name;
  }
  return null;
}

const within = (group: string, prefix: string) => prefix === '*' || group === prefix || group.startsWith(`${prefix}.`);

function returnsAnotherObject(registry: Catalog, other: AnyTool): boolean {
  const records = recordProducer(registry);
  const same = (a: AnyTool, b: AnyTool) => covers(outputFields(a), outputFields(b)) && covers(outputFields(b), outputFields(a));
  if (records !== null && other !== records && same(other, records)) return true;
  for (let at = parentOf(groupOf(other)); at !== ''; at = parentOf(at)) {
    const makers = registry.tools.filter((t) => groupOf(t) === at && writes(t) && t.permission.action === 'create' && allReferences(t).length === 0 && takeOf(t) === 'id');
    if (makers.some((maker) => same(other, maker))) return true;
  }
  return false;
}

export function optionalMakers(registry: Catalog, tool: AnyTool): Record<string, Maker> {
  const out: Record<string, Maker> = {};
  for (const field of optionalReferenceFields(tool)) {
    const maker = makerFor(registry, tool, field, 1);
    if (maker) out[field] = maker;
  }
  return out;
}

function makerFor(registry: Catalog, tool: AnyTool, field: string, depth: number): Maker | null {
  const stem = stemOf(field);
  const group = groupOf(tool);
  const declared = declaredFor(registry, group, stem);
  if (declared !== null) return { kind: 'declared', name: declared };
  if (stem !== null && USER_STEMS.has(stem)) return { kind: 'user' };
  if (stem === 'account') return { kind: 'account' };
  const records = recordProducer(registry);
  if (stem === 'record') return records && records !== tool ? toolMaker(registry, records, 'id', depth) : null;
  if (stem === 'entry' && undoTool(registry) === tool) {
    const seen = (other: AnyTool) => Number(other.tables.some((table) => tool.tables.includes(table)));
    const undoable = registry.tools
      .filter((other) => other !== tool && ownerMayCall(other) && other.actionClass === 'reversible' && 'tool' in other.undo && other.undo.tool === tool.name)
      .sort((a, b) => seen(b) - seen(a) || allReferences(a).length - allReferences(b).length);
    for (const candidate of undoable) {
      const needs = depth >= MAX_DEPTH ? null : makersFor(registry, candidate, depth + 1);
      if (needs) return { kind: 'entry', via: { tool: candidate, needs } };
    }
    return null;
  }
  const candidates = (groups: (other: AnyTool) => boolean) =>
    registry.tools
      .filter((other) => other !== tool && callableWrite(other) && groups(other) && takeOf(other) !== null && !allReferences(other).includes(field))
      .sort((a, b) => sharedPrefix(groupOf(b), group) - sharedPrefix(groupOf(a), group) || createFirst(a, b) || allReferences(a).length - allReferences(b).length);
  const pick = (list: AnyTool[]) => {
    for (const candidate of list) {
      const maker = toolMaker(registry, candidate, takeOf(candidate) ?? 'id', depth);
      if (maker) return maker;
    }
    return null;
  };
  const enclosing = () => {
    for (let at = parentOf(group); at !== ''; at = parentOf(at)) {
      const declaredHere = declaredFor(registry, at, null);
      if (declaredHere !== null) return { kind: 'declared', name: declaredHere } as const;
      const found = pick(candidates((other) => groupOf(other) === at));
      if (found) return found;
    }
    return null;
  };
  if (stem === null) {
    const own = pick(candidates((other) => groupOf(other) === group));
    if (own) return own;
    const listed = listedMaker(registry, tool, group);
    if (listed) return listed;
    return enclosing();
  }
  const namedGroups = candidates((other) => namesOfGroup(groupOf(other)).includes(stem) && !returnsAnotherObject(registry, other));
  const byName = registry.tools
    .filter((other) => other !== tool && ownerMayCall(other) && other.name.split('.').at(-1) === stem && outputFields(other).includes('id') && !allReferences(other).includes(field))
    .sort((a, b) => sharedPrefix(groupOf(b), group) - sharedPrefix(groupOf(a), group));
  const nearest = (list: readonly AnyTool[]) => Math.max(-1, ...list.map((other) => sharedPrefix(groupOf(other), group)));
  const order = nearest(byName) > nearest(namedGroups) ? [byName, namedGroups] : [namedGroups, byName];
  for (const list of order) {
    const found = pick(list);
    if (found) return found;
  }
  const around = enclosing();
  if (around) return around;
  return records && records !== tool ? toolMaker(registry, records, 'id', depth) : null;
}

const parentOf = (group: string) => group.split('.').slice(0, -1).join('.');

export function groupMakers(registry: Catalog, tool: AnyTool): AnyTool[] {
  const group = groupOf(tool);
  return registry.tools.filter((other) => other !== tool && groupOf(other) === group && callableWrite(other) && !namesItsOwnObject(other)).sort(createFirst);
}

function listedField(tool: AnyTool): string | null {
  for (const [key, schema] of Object.entries(tool.output.shape)) {
    if (!(schema instanceof z.ZodArray)) continue;
    const item: unknown = schema.element;
    if (item instanceof z.ZodObject && 'id' in item.shape && Object.keys(item.shape).some((name) => name.endsWith('Ids'))) return key;
  }
  return null;
}

function listedMaker(registry: Catalog, tool: AnyTool, group: string): Maker | null {
  let twice: AnyTool | null = null;
  for (let at = parentOf(group); at !== '' && twice === null; at = parentOf(at)) {
    twice = registry.tools.filter((other) => groupOf(other) === at && callableWrite(other) && takeOf(other) === 'id' && allReferences(other).length === 0).sort(createFirst)[0] ?? null;
  }
  twice ??= recordProducer(registry);
  if (!twice) return null;
  for (const list of registry.tools) {
    if (list === tool || list.actionClass !== 'read' || groupOf(list) !== group || requiredInputFields(list).length > 0) continue;
    const field = listedField(list);
    if (field) return { kind: 'listed', list, field, twice };
  }
  return null;
}

function neededFields(makers: Record<string, Maker>): string[] {
  return Object.values(makers).flatMap((maker) => {
    const needs = maker.kind === 'tool' ? maker.needs : maker.kind === 'entry' ? maker.via.needs : {};
    return [...Object.keys(needs), ...neededFields(needs)];
  });
}

const makesOnRead = (tool: AnyTool) => outputFields(tool).includes('id') && !('id' in tool.input.shape);

function readerFor(registry: Catalog, group: string, fields: readonly string[] | null, ownOnly: boolean): AnyTool | null {
  if (fields === null) return null;
  const groups: string[] = [];
  for (let at = group; at !== '' && (!ownOnly || groups.length === 0); at = at.split('.').slice(0, -1).join('.')) groups.push(at);
  const rank = (reader: AnyTool) => {
    const last = reader.name.split('.').at(-1);
    return last === 'get' ? 0 : last === 'list' ? 1 : 2;
  };
  for (const at of groups) {
    const readers = registry.tools.filter((other) => other.actionClass === 'read' && !makesOnRead(other) && groupOf(other) === at && covers(fields, requiredInputFields(other)));
    const sorted = readers.sort((a, b) => rank(a) - rank(b) || requiredInputFields(b).length - requiredInputFields(a).length);
    if (sorted[0]) return sorted[0];
  }
  return null;
}

export function planTool(registry: Catalog, tool: AnyTool): ToolPlan {
  const group = groupOf(tool);
  const siblings = registry.tools.filter((other) => groupOf(other) === group);
  const references = referenceFields(tool);
  const referenceLists = referenceListFields(tool);
  const wanted = [...references, ...referenceLists];
  const producers =
    references.length === 0 || declaredFor(registry, group, null) !== null
      ? []
      : siblings
          .filter(
            (other) =>
              other !== tool &&
              callableWrite(other) &&
              !namesItsOwnObject(other) &&
              !allReferences(other).some((field) => references.includes(field)) &&
              covers(madeObject(other).fields, references),
          )
          .sort(createFirst);
  let producer: AnyTool | null = null;
  let producerNeeds: Record<string, Maker> = {};
  let makers: Record<string, Maker> = {};
  for (const candidate of producers) {
    const needs = makersFor(registry, candidate, 1);
    const lists = needs && makersFor(registry, tool, 1, referenceLists);
    if (needs && lists) {
      producer = candidate;
      producerNeeds = needs;
      makers = lists;
      break;
    }
  }
  if (!producer && wanted.length > 0) makers = makersFor(registry, tool, 0) ?? {};
  const place = tool.scope === 'account' ? 'account' : 'sub-account';
  const always = (other: AnyTool) => Number(other.sensitive !== false && other.sensitive.appliesTo === undefined);
  const fileable = registry.tools.filter((other) => needsAPerson(other, place)).sort((a, b) => always(b) - always(a));
  const made = producer !== null || Object.keys(makers).length > 0;
  const filer = !made && references.length === 1 ? (fileable.find((other) => other.sensitive !== false) ?? fileable[0] ?? null) : null;
  const fields = producer
    ? madeObject(producer).fields
    : filer
      ? references
      : Object.keys(makers).length > 0
        ? [...new Set([...wanted, ...neededFields(makers)])]
        : tool.actionClass === 'read'
          ? null
          : madeObject(tool).fields;
  const selfUndo = 'tool' in tool.undo && tool.undo.tool === tool.name;
  const setup = wanted.length === 0 && registry.declared.includes(`${group}:${SETUP}`) ? `${group}:${SETUP}` : null;
  const reader = selfUndo ? null : readerFor(registry, group, fields, !made && filer === null && setup === null);
  const recordFields = Object.entries(makers)
    .filter(([, maker]) => maker.kind === 'tool' && maker.tool === recordProducer(registry))
    .map(([field]) => field);
  const records = recordReader(registry);
  const observer: Observer = {
    reader: reader ? { tool: reader, input: Object.fromEntries(Object.keys(reader.input.shape).map((f) => [f, f])) } : null,
    records: reader === null && records && recordFields.length > 0 && records !== tool ? { tool: records, fields: recordFields } : null,
    tables: reader === null && tool.actionClass !== 'read' ? tool.tables.filter((table) => table !== 'activity_log' && !table.startsWith('outbox')) : [],
  };
  const undo = 'tool' in tool.undo ? (registry.get(tool.undo.tool) ?? null) : null;
  const known = [...wanted, ...neededFields(makers)];
  const declaredObject = declaredFor(registry, group, null) !== null;
  const knownOrLists = [...known, ...known.map(listOf)];
  const stateChangers = producer
    ? siblings.filter(
        (other) => callableWrite(other) && other !== producer && referenceFields(other).length > 0 && covers(madeObject(producer).fields, referenceFields(other)),
      )
    : siblings.filter(
        (other) =>
          callableWrite(other) && other !== tool && allReferences(other).length > 0 && (declaredObject || !namesItsOwnObject(other)) && covers(declaredObject ? knownOrLists : known, allReferences(other)),
      );
  const optional: Record<string, Maker> = {};
  const named = new Set(tool.examples.flatMap((example) => Object.entries(example).filter(([, value]) => typeof value === 'string').map(([field]) => field)));
  for (const field of optionalReferenceFields(tool)) {
    if (!named.has(field)) continue;
    const maker = makerFor(registry, tool, field, 1);
    if (maker) optional[field] = maker;
  }
  return { tool, group, references, referenceLists, producer, producerNeeds, makers, filer, reader, observer, undo, place, stateChangers, optional, produces: producer ? madeObject(producer).key : null, returns: writes(tool) ? madeObject(tool).key : null, setup, producerSetup: producer !== null && registry.declared.includes(`${group}:${PRODUCER_SETUP}`) ? `${group}:${PRODUCER_SETUP}` : null };
}

export function fieldsFor(needed: readonly string[], object: Record<string, unknown>): Record<string, unknown> | null {
  const picked: Record<string, unknown> = {};
  for (const field of needed) {
    if (!(field in object)) return null;
    picked[field] = object[field];
  }
  return picked;
}

export function answeredIn(tool: AnyTool, field: string): string | null {
  const stem = stemOf(field);
  if ('id' in tool.output.shape) {
    if (stem === null) return 'id';
    for (let at = groupOf(tool); at !== ''; at = parentOf(at)) if (namesOfGroup(at).includes(stem)) return 'id';
  }
  return field in tool.output.shape ? field : null;
}
