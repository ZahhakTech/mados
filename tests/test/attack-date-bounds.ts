// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { inputJsonSchema, type AnyTool } from '@mados/tools';
import type { Harness, Outcome } from '../src/index.ts';
import { OWNER, rest } from './attack-calendars.ts';

export type Json = Record<string, unknown>;
export const MODULES = ['account', 'billing', 'conversations', 'opportunities', 'payments', 'reporting', 'tasks', 'wallet', 'workflows', 'ai', 'marketing', 'memberships', 'phone', 'platform', 'sites', 'calendars'] as const;
export const DATES = ['0020-11-23', '0202-11-23', '3000-01-01', '1899-12-31'];
export const INSTANTS = DATES.map((d) => `${d}T10:00:00Z`);
const index = JSON.parse(readFileSync(new URL('../../acceptance/contracts/index.json', import.meta.url), 'utf8')) as { tools: Record<string, { module?: string }> };
export const moduleOf = (tool: AnyTool) => index.tools[tool.name]?.module ?? tool.name.split('.')[0] ?? '';

export function resolve(schema: Json, root: Json): Json {
  const ref = schema['$ref'];
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  const found = ref.slice(2).split('/').reduce<unknown>((at, key) => (at !== null && typeof at === 'object' ? (at as Json)[key] : undefined), root);
  return found !== null && typeof found === 'object' ? resolve(found as Json, root) : schema;
}

export function formatOf(schema: Json, root: Json): 'date' | 'date-time' | null {
  const s = resolve(schema, root);
  const f = s['format'];
  if (f === 'date' || f === 'date-time') return f;
  for (const key of ['anyOf', 'oneOf']) {
    const choices = s[key];
    if (Array.isArray(choices)) for (const c of choices as Json[]) {
      const inner = formatOf(c, root);
      if (inner) return inner;
    }
  }
  return null;
}

export function objectProps(schema: Json, root: Json): Record<string, Json> {
  const s = resolve(schema, root);
  if (s['properties']) return s['properties'] as Record<string, Json>;
  for (const key of ['anyOf', 'oneOf']) {
    const choices = s[key];
    if (Array.isArray(choices)) for (const c of choices as Json[]) {
      const found = objectProps(c, root);
      if (Object.keys(found).length) return found;
    }
  }
  return {};
}

export function hoursPaths(schema: Json, root: Json, at: string[] = [], depth = 0): string[][] {
  if (depth > 3) return [];
  const props = objectProps(schema, root);
  if (at.length > 0 && 'exceptions' in props && 'weekly' in props) return [at];
  return Object.entries(props).flatMap(([key, sub]) => hoursPaths(sub, root, [...at, key], depth + 1));
}

export function setAt(value: Json, path: string[], make: (base: Json | undefined) => Json): Json {
  const [head, ...rest] = path;
  if (head === undefined) return make(value);
  const here = value[head] !== null && typeof value[head] === 'object' ? (value[head] as Json) : undefined;
  return { ...value, [head]: rest.length ? setAt(here ?? {}, rest, make) : make(here) };
}

export const namesField = (o: Outcome, field: string) => !o.ok && o.error.code === 'invalid_input' && (o.error.fields ?? []).some((f) => f.path === field || f.path.startsWith(`${field}.`) || f.path.startsWith(`${field}[`));

export interface Sweep {
  inside: string[];
  taken: string[];
  refused: Map<string, string[]>;
  others: string[];
}

export async function sweep(h: Harness): Promise<Sweep> {
  const out: Sweep = { inside: [], taken: [], refused: new Map(), others: [] };
  for (const tool of h.registry.tools) {
    const module = moduleOf(tool);
    if (!(MODULES as readonly string[]).includes(module)) continue;
    const root = inputJsonSchema(tool);
    const props = (resolve(root, root)['properties'] ?? {}) as Record<string, Json>;
    const example = ((tool as unknown as { examples?: Json[] }).examples ?? [])[0] ?? {};
    const fields: { path: string; format: 'date' | 'date-time'; input: (value: string) => Json }[] = [];
    for (const [field, schema] of Object.entries(props)) {
      const format = formatOf(schema, root);
      if (format) fields.push({ path: field, format, input: (value) => ({ ...example, [field]: value }) });
      const inner = (resolve(schema, root)['properties'] ?? {}) as Record<string, Json>;
      for (const [sub, subSchema] of Object.entries(inner)) {
        const subFormat = formatOf(subSchema, root);
        const base = (example[field] ?? {}) as Json;
        if (subFormat) fields.push({ path: `${field}.${sub}`, format: subFormat, input: (value) => ({ ...example, [field]: { ...base, [sub]: value } }) });
      }
    }
    const subAccount = (tool as unknown as { scope?: string }).scope === 'account' ? null : 'Acme';
    for (const field of fields) {
      let all = true;
      for (const value of field.format === 'date' ? DATES : INSTANTS) {
        const answer = await rest(h, OWNER, subAccount).call(tool.name, field.input(value));
        const at = `${tool.name} ${field.path}=${value}`;
        if (answer.ok) out.taken.push(`${at}: taken`);
        else if (answer.error.code === 'internal') out.inside.push(at);
        else if (namesField(answer, field.path)) continue;
        else if (answer.error.code === 'invalid_input') out.taken.push(`${at}: let through, then ${JSON.stringify(answer.error.fields ?? answer.error.message).slice(0, 160)}`);
        else out.others.push(`${at}: ${answer.error.code}`);
        all = false;
      }
      if (all) out.refused.set(module, [...(out.refused.get(module) ?? []), `${tool.name}.${field.path}`]);
    }
  }
  return out;
}
