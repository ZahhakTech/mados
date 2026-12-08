// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type * as z from 'zod';

type Mark = { kind: 'proof'; countedBy: string | null } | { kind: 'not-a-guess' };
const marks = new WeakMap<object, Mark>();

export function proofSecret<S extends z.ZodType>(schema: S, countedBy?: string): S {
  marks.set(schema, { kind: 'proof', countedBy: countedBy ?? null });
  return schema;
}

export function notAGuess<S extends z.ZodType>(schema: S): S {
  marks.set(schema, { kind: 'not-a-guess' });
  return schema;
}

const TYPED_SECRET_NAMES = new Set(['password', 'newpassword', 'currentpassword', 'otp', 'pin', 'passkey', 'proof', 'recovery', 'recoverycode']);
const PUBLIC: readonly string[] = ['visitor', 'member', 'live-ai-agent', 'provider'];

type ZodDef = { type: string } & Record<string, unknown>;
const defOf = (schema: unknown): ZodDef | null => (schema as { _zod?: { def?: ZodDef } } | null)?._zod?.def ?? null;

function markOf(schema: unknown): Mark | null {
  let node: unknown = schema;
  for (let depth = 0; node !== undefined && node !== null && depth < 8; depth++) {
    const mark = typeof node === 'object' ? marks.get(node) : undefined;
    if (mark !== undefined) return mark;
    node = defOf(node)?.['innerType'];
  }
  return null;
}

function fieldsOf(schema: unknown, prefix = '', depth = 0): { path: string; key: string; node: unknown }[] {
  if (depth > 4) return [];
  let def = defOf(schema);
  while (def && def['innerType'] !== undefined) def = defOf(def['innerType']);
  if (!def) return [];
  if (def.type === 'array') return fieldsOf(def['element'], prefix, depth + 1);
  if (def.type === 'union') return ((def['options'] ?? []) as unknown[]).flatMap((option) => fieldsOf(option, prefix, depth + 1));
  if (def.type !== 'object') return [];
  return Object.entries((def['shape'] ?? {}) as Record<string, unknown>).flatMap(([key, node]) => [{ path: `${prefix}${key}`, key, node }, ...fieldsOf(node, `${prefix}${key}.`, depth + 1)]);
}

interface Checked {
  name: string;
  input: unknown;
  principals: readonly string[];
  attemptLimits?: readonly unknown[];
  calls?: readonly string[] | 'any';
  includes?: readonly string[];
}

export function typedSecretProblems(tool: Checked, byName: ReadonlyMap<string, Checked>): string[] {
  const problems: string[] = [];
  const publicCaller = tool.principals.some((kind) => PUBLIC.includes(kind));
  for (const { path, key, node } of fieldsOf(tool.input)) {
    const mark = markOf(node);
    if (mark === null) {
      const name = key.toLowerCase();
      if (TYPED_SECRET_NAMES.has(name) || (publicCaller && name === 'code')) problems.push(`its input's ${path} is named like a typed secret: mark it proofSecret() (a proof checked by trying it, counted by an attempt limit) or notAGuess() (set, not proved: a new password, an OAuth code)`);
      continue;
    }
    if (mark.kind !== 'proof') continue;
    if (mark.countedBy === null) {
      if ((tool.attemptLimits ?? []).length === 0) problems.push(`its input's ${path} is a typed secret it checks (proofSecret) with no attempt limit: list one in attemptLimits and count each try before the check`);
      continue;
    }
    const checker = byName.get(mark.countedBy);
    if (!checker) problems.push(`its input's ${path} names ${mark.countedBy} as counting its tries, which is not registered`);
    else if ((checker.attemptLimits ?? []).length === 0) problems.push(`its input's ${path} names ${mark.countedBy} as counting its tries, which lists no attempt limit`);
    else if (!(tool.calls === 'any' || (tool.calls ?? []).includes(mark.countedBy) || (tool.includes ?? []).includes(mark.countedBy))) {
      problems.push(`its input's ${path} names ${mark.countedBy} as counting its tries, which it neither calls nor includes`);
    }
  }
  return problems;
}
