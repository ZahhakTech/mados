// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

const BEARER = new WeakSet<object>();
const CREDENTIAL = new WeakMap<object, string>();

export function bearerText(): z.ZodString;
export function bearerText<S extends z.ZodType>(schema: S): S;
export function bearerText(schema: z.ZodType = z.string()): z.ZodType {
  BEARER.add(schema);
  return schema;
}

export function credentialText(what: string): z.ZodString;
export function credentialText<S extends z.ZodType>(what: string, schema: S): S;
export function credentialText(what: string, schema: z.ZodType = z.string()): z.ZodType {
  CREDENTIAL.set(schema, what);
  return bearerText(schema);
}

type ZodDef = { type: string } & Record<string, unknown>;
const zodDef = (schema: unknown): ZodDef | null => (schema as { _zod?: { def?: ZodDef } } | null)?._zod?.def ?? null;

function marked(schema: unknown): boolean {
  let node: unknown = schema;
  for (let i = 0; i < 8 && node !== undefined && node !== null; i++) {
    if (typeof node === 'object' && BEARER.has(node)) return true;
    const def = zodDef(node);
    if (!def) return false;
    node = def['innerType'] ?? (def.type === 'pipe' ? def['out'] : undefined);
  }
  return false;
}

function credentialMark(schema: unknown): string | undefined {
  let node: unknown = schema;
  for (let i = 0; i < 8 && node !== undefined && node !== null; i++) {
    const what = typeof node === 'object' ? CREDENTIAL.get(node) : undefined;
    if (what !== undefined) return what;
    const def = zodDef(node);
    if (!def) return undefined;
    node = def['innerType'] ?? (def.type === 'pipe' ? def['out'] : undefined);
  }
  return undefined;
}

export interface TextLeaf {
  path: string;
  key: string;
  bearer: boolean;
  credential?: string;
}

export function textLeaves(schema: unknown, prefix = '', depth = 0, out: TextLeaf[] = []): TextLeaf[] {
  let def = zodDef(schema);
  while (def && (def['innerType'] !== undefined || def.type === 'pipe')) def = zodDef(def['innerType'] ?? def['out']);
  if (!def || depth > 6) return out;
  if (def.type === 'array') return textLeaves(def['element'], prefix, depth + 1, out);
  if (def.type === 'union') {
    for (const option of (def['options'] as unknown[] | undefined) ?? []) textLeaves(option, prefix, depth + 1, out);
    return out;
  }
  if (def.type !== 'object') return out;
  for (const [key, node] of Object.entries((def['shape'] ?? {}) as Record<string, unknown>)) {
    let inner = zodDef(node);
    while (inner && (inner['innerType'] !== undefined || inner.type === 'pipe')) inner = zodDef(inner['innerType'] ?? inner['out']);
    const element = inner?.type === 'array' ? zodDef(inner['element']) : inner;
    const path = `${prefix}${key}`;
    if (element?.type === 'string' && !out.some((leaf) => leaf.path === path)) {
      const credential = credentialMark(node) ?? (inner?.type === 'array' ? credentialMark(inner['element']) : undefined);
      out.push({ path, key, bearer: marked(node) || (inner?.type === 'array' && marked(inner['element'])), ...(credential === undefined ? {} : { credential }) });
    }
    textLeaves(node, `${path}.`, depth + 1, out);
  }
  return out;
}

const CREDENTIALS = new WeakMap<object, { of: string | undefined }>();
export function credentialOf(tool: { answersCredential?: string | false; output: unknown; bearer?: { paths: readonly string[] } }): string | undefined {
  if (typeof tool.answersCredential === 'string') return tool.answersCredential;
  if (tool.output === null || typeof tool.output !== 'object') return undefined;
  let found = CREDENTIALS.get(tool);
  if (found === undefined) {
    const bearer = tool.bearer?.paths ?? [];
    found = { of: textLeaves(tool.output).find((leaf) => leaf.credential !== undefined && !coveredBy(leaf.path, bearer))?.credential };
    CREDENTIALS.set(tool, found);
  }
  return found.of;
}

export const coveredBy = (path: string, listed: readonly string[]): boolean => listed.some((p) => path === p || path.startsWith(`${p}.`));

export function hasPath(schema: unknown, path: string): boolean {
  const [head, ...rest] = path.split('.');
  let def = zodDef(schema);
  while (def && (def['innerType'] !== undefined || def.type === 'pipe' || def.type === 'array')) def = zodDef(def['innerType'] ?? def['out'] ?? def['element']);
  if (!def || head === undefined) return false;
  if (def.type === 'union') return ((def['options'] as unknown[] | undefined) ?? []).some((option) => hasPath(option, path));
  if (def.type !== 'object') return false;
  const node = ((def['shape'] ?? {}) as Record<string, unknown>)[head];
  if (node === undefined) return false;
  return rest.length === 0 || hasPath(node, rest.join('.'));
}

export function withoutSecretsOf(tool: { shownOnce?: readonly string[] | undefined; notShownOnce?: readonly string[] | undefined; bearer?: { paths: readonly string[] } | undefined }, data: unknown): unknown {
  return withoutBearer(data, [...(tool.shownOnce ?? []), ...(tool.notShownOnce ?? []), ...(tool.bearer?.paths ?? [])]);
}

export function withoutBearer(data: unknown, paths: readonly string[]): unknown {
  let out = data;
  for (const path of paths) out = nulled(out, path.split('.'));
  return out;
}

function nulled(value: unknown, path: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => nulled(item, path));
  if (value === null || typeof value !== 'object') return value;
  const [head, ...rest] = path;
  if (head === undefined || !Object.hasOwn(value, head)) return value;
  const record = value as Record<string, unknown>;
  return { ...record, [head]: rest.length === 0 ? null : nulled(record[head], rest) };
}
