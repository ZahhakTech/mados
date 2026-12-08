// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { modelNote, namesId } from '@mados/tools';
import * as z from 'zod';
import { FIELD_TYPES, type FieldCondition as FieldConditionShape, type FieldType as FieldTypeName, type Formula as FormulaShape } from './fields.ts';
import { MONEY_FILTER_VALUE, OPERATORS, type Condition as ConditionShape, type Filter as FilterShape, type Sort as SortShape } from './filter.ts';
import { KINDS } from './kinds.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export type Condition = ConditionShape;
export type Filter = FilterShape;
export type Sort = SortShape;
export type FieldType = FieldTypeName;
export type Formula = FormulaShape;
export type FieldCondition = FieldConditionShape;

export const StaffSeatPrice = z.object({
  price: z.object({ amountMicros: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) }),
  interval: z.enum(['month', 'year']),
}).nullable();
export type StaffSeatPrice = z.infer<typeof StaffSeatPrice>;

export const Id = z.uuid();
export const UserId = namesId({ staff: true });
export const RecordId = namesId({ record: true });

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

export const ListCount = z.boolean().optional().describe("false answers the page without counting every match; count then holds only this page's rows.");

const CUSTOM_KIND = z.string().regex(/^custom:[0-9a-f-]{36}$/);
const kindsWhere = (keep: (name: string) => boolean): [string, ...string[]] => {
  const names = Object.keys(KINDS).filter(keep);
  const first = names[0];
  if (first === undefined) throw new Error('no built-in kind of Record');
  return [first, ...names.slice(1)];
};
export const RecordKind = z.union([z.enum(kindsWhere(() => true)), CUSTOM_KIND]);
export const FieldRecordKind = z.union([z.enum(kindsWhere((name) => KINDS[name]?.noCustomFields !== true)), CUSTOM_KIND]);

export const PrincipalRef = z.object({ kind: z.string(), id: z.string() });
export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);

export const Condition: z.ZodType<ConditionShape> = z.object({ field: z.string().min(1), op: z.enum(OPERATORS), value: modelNote(z.unknown(), MONEY_FILTER_VALUE).optional() });
export const Filter: z.ZodType<FilterShape> = z.lazy(() => z.union([Condition, z.object({ all: z.array(Filter) }), z.object({ any: z.array(Filter) })]));
export const Sort = z.object({ field: z.string().min(1), direction: z.enum(['asc', 'desc']).default('asc') });

export const OwnerOut = z.object({ recordId: Id, ownerId: Id.nullable() });
export const FollowersOut = z.object({ recordId: Id, followerIds: z.array(Id) });

export const SmartList = z.object({
  id: Id,
  name: z.string(),
  kind: RecordKind,
  ownerId: Id,
  filter: Filter.nullable(),
  columns: z.array(z.string()),
  sort: z.array(Sort),
  sharedWith: z.object({ userIds: z.array(Id), subAccount: z.boolean() }),
  deletedAt: BoundedInstant.nullable(),
});

export const Tag = z.object({ id: Id, name: z.string(), color: z.string().nullable(), category: z.string().nullable() });

export const FieldType = z.enum(FIELD_TYPES);
export const Formula = z.object({ op: z.enum(['sum', 'difference', 'days-between']), fieldIds: z.array(Id).min(2) });
export const FieldCondition = z.object({ fieldId: Id, op: z.enum(['is', 'not_empty', 'more_than']), value: z.unknown().optional() });
export const CustomField = z.object({
  id: Id,
  key: z.string(),
  kind: RecordKind,
  name: z.string(),
  type: FieldType,
  folderId: Id,
  required: z.boolean(),
  options: z.array(z.string()),
  optionImages: z.record(z.string(), z.object({ fileId: Id, url: z.string() })),
  formula: Formula.nullable(),
  condition: FieldCondition.nullable(),
});
export const FieldFolder = z.object({ id: Id, kind: RecordKind, name: z.string(), position: z.number().int(), isDefault: z.boolean() });
