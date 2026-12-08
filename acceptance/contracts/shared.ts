// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Outcome } from '../../tests/src/drivers.ts';
import { z } from '../../tests/src/zod.ts';

export { z };

export type ErrorCode = Extract<Outcome, { ok: false }>['error']['code'];

export interface Contract<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  name: string;
  input: I;
  output: O;
  errors: Partial<Record<ErrorCode, string>>;
}

export function contract<I extends z.ZodType, O extends z.ZodType>(c: Contract<I, O>): Contract<I, O> {
  return c;
}

export type In<C extends Contract> = z.input<C['input']>;
export type Out<C extends Contract> = z.output<C['output']>;

export const Id = z.uuid();

export function jsonParam<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }, schema);
}

export function listParam<T extends z.ZodType>(item: T) {
  return z.preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(item));
}

export const RecordKind = z.union([
  z.enum(['contact', 'company', 'opportunity', 'task', 'project', 'ticket', 'booking', 'product', 'prospect', 'affiliate']),
  z.string().regex(/^custom:[0-9a-f-]{36}$/),
]);

export const PrincipalRef = z.object({ kind: z.string(), id: z.string() });

export const FieldName = z.string().min(1);

export const Operator = z.enum([
  'is',
  'is_not',
  'contains',
  'starts_with',
  'empty',
  'not_empty',
  'more_than',
  'less_than',
  'between',
  'before',
  'after',
  'in_last_days',
]);

export interface Condition {
  field: string;
  op: z.infer<typeof Operator>;
  value?: unknown;
}
export type Filter = Condition | { all: Filter[] } | { any: Filter[] };

export const Condition: z.ZodType<Condition> = z.object({ field: FieldName, op: Operator, value: z.unknown().optional() });
export const Filter: z.ZodType<Filter> = z.lazy(() => z.union([Condition, z.object({ all: z.array(Filter) }), z.object({ any: z.array(Filter) })]));
export const Sort = z.object({ field: FieldName, direction: z.enum(['asc', 'desc']).default('asc') });

export const ActivityEntry = z.object({
  id: Id,
  at: z.iso.datetime(),
  action: z.string(),
  actionClass: z.enum(['reversible', 'compensatable', 'irreversible']),
  principal: PrincipalRef,
  onBehalfOf: z.string().nullable(),
  undoOf: Id.nullable(),
  lines: z.array(z.object({ recordKind: z.string(), recordId: Id, before: z.unknown(), after: z.unknown() })),
});
