// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

export type NamedBy = { staff: true } | { record: true } | { read: string };

const NAMES = new WeakMap<object, NamedBy>();

export function namesId(names: NamedBy): ReturnType<typeof z.uuid>;
export function namesId<S extends z.ZodType>(names: NamedBy, schema: S): S;
export function namesId(names: NamedBy, schema: z.ZodType = z.uuid()): z.ZodType {
  NAMES.set(schema, names);
  return schema;
}

export interface NamedId {
  path: readonly (string | number)[];
  id: string;
  names: NamedBy;
}

type ZodDef = { type: string } & Record<string, unknown>;
const zodDef = (schema: unknown): ZodDef | null => (schema as { _zod?: { def?: ZodDef } } | null)?._zod?.def ?? null;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const WRAPPERS: ReadonlySet<string> = new Set(['optional', 'nullable', 'default', 'prefault', 'nonoptional', 'readonly', 'catch', 'success']);

export function namedIds(schema: z.ZodType, input: unknown): NamedId[] {
  const out = new Map<string, NamedId>();
  const visit = (node: unknown, value: unknown, path: (string | number)[], depth: number): void => {
    if (depth > 24 || value === undefined || value === null || node === undefined || node === null) return;
    if (typeof node === 'object' && NAMES.has(node)) {
      const names = NAMES.get(node);
      if (names !== undefined && typeof value === 'string') out.set(path.join('\u0000'), { path, id: value, names });
      return;
    }
    const def = zodDef(node);
    if (!def) return;
    const inner = WRAPPERS.has(def.type) ? def['innerType'] : def.type === 'pipe' ? def['in'] : def.type === 'lazy' && typeof def['getter'] === 'function' ? (def['getter'] as () => unknown)() : undefined;
    if (inner !== undefined) {
      visit(inner, value, path, depth + 1);
      return;
    }
    if (def.type === 'array' && Array.isArray(value)) {
      value.forEach((item, i) => visit(def['element'], item, [...path, i], depth + 1));
      return;
    }
    if (def.type === 'object' && isObject(value)) {
      const shape = def['shape'];
      if (!isObject(shape)) return;
      for (const [key, field] of Object.entries(shape)) visit(field, value[key], [...path, key], depth + 1);
      return;
    }
    if (def.type === 'record' && isObject(value)) {
      for (const [key, item] of Object.entries(value)) visit(def['valueType'], item, [...path, key], depth + 1);
      return;
    }
    if (def.type === 'union' && Array.isArray(def['options'])) for (const option of def['options']) visit(option, value, path, depth + 1);
  };
  visit(schema, input, [], 0);
  return [...out.values()];
}
