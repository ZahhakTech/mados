// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { forModels } from '@mados/ai';
import { inputJsonSchema } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 300_000);
afterAll(async () => {
  await h.close();
});

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function listsWithoutItems(schema: unknown, path = 'input'): string[] {
  if (Array.isArray(schema)) return schema.flatMap((part, i) => listsWithoutItems(part, `${path}[${i}]`));
  if (!record(schema)) return [];
  const type = schema['type'];
  const here = (type === 'array' || (Array.isArray(type) && type.includes('array'))) && !record(schema['items']) ? [path] : [];
  return [...here, ...Object.entries(schema).flatMap(([key, value]) => listsWithoutItems(value, key === 'properties' ? path : `${path}.${key}`))];
}

function fixedLists(schema: unknown, path = 'input'): [string, Record<string, unknown>][] {
  if (Array.isArray(schema)) return schema.flatMap((part, i) => fixedLists(part, `${path}[${i}]`));
  if (!record(schema)) return [];
  const here: [string, Record<string, unknown>][] = Array.isArray(schema['prefixItems']) ? [[path, schema]] : [];
  return [...here, ...Object.entries(schema).flatMap(([key, value]) => fixedLists(value, key === 'properties' ? path : `${path}.${key}`))];
}

function sentParts(schema: unknown, path = 'input'): [string, Record<string, unknown>][] {
  if (!record(schema)) return [];
  const below = (value: unknown, at: string): [string, Record<string, unknown>][] => (Array.isArray(value) ? value.flatMap((part, i) => sentParts(part, `${at}[${i}]`)) : sentParts(value, at));
  const properties = record(schema['properties']) ? Object.entries(schema['properties']).flatMap(([key, value]) => sentParts(value, `${path}.${key}`)) : [];
  return [[path, schema], ...properties, ...(['items', 'allOf', 'anyOf', 'oneOf'] as const).flatMap((key) => below(schema[key], `${path}.${key}`))];
}

function choices(part: Record<string, unknown>): unknown[] | undefined {
  const listed: unknown = part['enum'];
  if (listed !== undefined && listed !== null) return Array.isArray(listed) ? (listed as unknown[]) : [listed];
  return part['const'] !== undefined ? [part['const']] : undefined;
}

function choicesTaken(part: Record<string, unknown>, values: unknown[]): boolean {
  const type = part['type'];
  const allows = (t: string) => type === undefined || type === t || (Array.isArray(type) && type.includes(t));
  const nullable = (Array.isArray(type) && type.includes('null')) || (type === undefined && values.includes(null));
  if (values.length > 0 && values.every((v) => v === null) && (type === undefined || type === 'null' || (Array.isArray(type) && type.includes('null')))) return true;
  const kept = nullable ? values.filter((v) => v !== null) : values;
  if (kept.length === 0) return false;
  if (allows('string') && kept.every((v) => typeof v === 'string')) return true;
  if ((allows('number') || allows('integer')) && kept.every((v) => typeof v === 'number' && Number.isFinite(v)) && (allows('number') || kept.every((v) => Number.isInteger(v)))) return true;
  return allows('boolean') && kept.every((v) => typeof v === 'boolean');
}

describe("a tool's input as a model's provider takes it", () => {
  it('regression: a list of a fixed length (a tuple) in a tool\'s input reaches the model as a list with `items` and its length, in every registered tool', () => {
    const tools = h.registry.tools;
    if (tools.length < 500) throw new Error(`the test could not get to its question: the registry holds ${tools.length} tools`);
    const raw = tools.flatMap((t) => fixedLists(inputJsonSchema(t)).map(([path]) => `${t.name}: ${path}`));
    if (raw.length < 3) throw new Error(`the test could not get to its question: only ${raw.length} registered tools take a list of a fixed length (${raw.join(', ')})`);
    const sent = tools.map((t) => ({ name: t.name, raw: fixedLists(inputJsonSchema(t)), schema: forModels(inputJsonSchema(t)) }));
    expect(sent.flatMap((t) => listsWithoutItems(t.schema).map((path) => `${t.name}: ${path}`)), 'lists with no items, by tool').toEqual([]);
    expect(sent.flatMap((t) => fixedLists(t.schema).map(([path]) => `${t.name}: ${path}`)), 'lists still said item by item (prefixItems)').toEqual([]);
    const at = (schema: unknown, path: string): unknown => path.split('.').slice(1).reduce<unknown>((part, key) => (record(part) ? (record(part['properties']) && key in part['properties'] ? part['properties'][key] : part[key]) : undefined), schema);
    const lengths = sent.flatMap((t) =>
      t.raw.map(([path, list]) => {
        const now = at(t.schema, path);
        const places = (list['prefixItems'] as unknown[]).length;
        return record(now) && now['minItems'] === places && now['maxItems'] === places ? [] : [`${t.name}: ${path} ${JSON.stringify(now)}`];
      }),
    );
    expect(lengths.flat(), 'lists whose length is not said').toEqual([]);
  });

  it("regression: no tool's input reaches the model with the empty text as a choice (`const: ''`, or `''` in an `enum`), in every registered tool", () => {
    const tools = h.registry.tools;
    if (tools.length < 500) throw new Error(`the test could not get to its question: the registry holds ${tools.length} tools`);
    const empty = (schema: unknown) => sentParts(schema).flatMap(([path, part]) => ((choices(part) ?? []).includes('') ? [path] : []));
    const raw = tools.flatMap((t) => empty(inputJsonSchema(t)).map((path) => `${t.name}: ${path}`));
    if (!raw.some((at) => at.includes('thankYou.email'))) throw new Error(`the test could not get to its question: the Video collector's thank-you email does not allow the empty text as a choice (those that do: ${raw.join(', ') || 'none'})`);
    expect(tools.flatMap((t) => empty(forModels(inputJsonSchema(t))).map((path) => `${t.name}: ${path}`)), 'parts with the empty text as a choice, by tool').toEqual([]);
  });

  it("regression: no tool's input reaches the model with an empty list of choices (`enum: []`), in every registered tool", () => {
    const tools = h.registry.tools;
    if (tools.length < 500) throw new Error(`the test could not get to its question: the registry holds ${tools.length} tools`);
    const none = (schema: unknown) => sentParts(schema).flatMap(([path, part]) => (Array.isArray(part['enum']) && part['enum'].length === 0 ? [path] : []));
    expect(tools.flatMap((t) => none(forModels(inputJsonSchema(t))).map((path) => `${t.name}: ${path}`)), 'empty lists of choices, by tool').toEqual([]);
  });

  it("regression: every tool's fixed choices reach the model all of one kind its `type` allows, in every registered tool", () => {
    const tools = h.registry.tools;
    if (tools.length < 500) throw new Error(`the test could not get to its question: the registry holds ${tools.length} tools`);
    const withChoices = tools.filter((t) => sentParts(inputJsonSchema(t)).some(([, part]) => choices(part) !== undefined));
    if (withChoices.length < 100) throw new Error(`the test could not get to its question: only ${withChoices.length} registered tools have fixed choices`);
    const refused = (schema: unknown) =>
      sentParts(schema).flatMap(([path, part]) => {
        const values = choices(part);
        return values === undefined || choicesTaken(part, values) ? [] : [`${path} ${JSON.stringify({ type: part['type'], values })}`];
      });
    expect(tools.flatMap((t) => refused(forModels(inputJsonSchema(t))).map((at) => `${t.name}: ${at}`)), 'choices the provider refuses, by tool').toEqual([]);
  });

  it("regression: no tool's input reaches the model with a reference (`$ref`) left in it, in every registered tool", () => {
    const tools = h.registry.tools;
    if (tools.length < 500) throw new Error(`the test could not get to its question: the registry holds ${tools.length} tools`);
    if (!tools.some((t) => JSON.stringify(inputJsonSchema(t)).includes('"$ref"'))) throw new Error('the test could not get to its question: no registered tool names a shape by reference');
    const refs = (schema: unknown) => sentParts(schema).flatMap(([path, part]) => (part['$ref'] !== undefined ? [path] : []));
    expect(tools.flatMap((t) => refs(forModels(inputJsonSchema(t))).map((path) => `${t.name}: ${path}`)), 'references left, by tool').toEqual([]);
  });
});
