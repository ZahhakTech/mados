// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError } from '@mados/tools';
import { ACCESS_RULES, FIELD_TYPES, NAME, RESERVED_FIELDS, type AccessRule, type FieldType } from './schemas.ts';
import type { TableDef } from './store.ts';

export interface Problem {
  path: string;
  message: string;
}

export function refuse(problems: readonly Problem[]): never {
  const first = problems[0];
  throw new ToolError({
    code: 'invalid_input',
    message: problems.length === 1 ? (first?.message ?? 'Invalid input.') : `${first?.message ?? ''} (and ${problems.length - 1} more)`,
    fields: problems.map((p) => ({ path: p.path, message: p.message })),
  });
}

export const MAX_TABLES = 50;
export const MAX_FIELDS = 100;
export const MAX_ROW_BYTES = 64 * 1024;

const nameProblem = (what: string, name: string): string | null =>
  NAME.test(name) ? null : `"${name}" is not a ${what} name: use lower-case letters, digits, "-" and "_", starting with a letter (at most 63 characters).`;

export function checkTables(input: readonly { name: string; fields: readonly { name: string; type: string }[]; access: string }[]): { tables: TableDef[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const tables: TableDef[] = [];
  const seen = new Set<string>();
  input.forEach((table, n) => {
    const path = `tables.${n}`;
    const name = table.name.trim();
    const bad = nameProblem('table', name);
    if (bad) problems.push({ path: `${path}.name`, message: bad });
    else if (seen.has(name)) problems.push({ path: `${path}.name`, message: `The table "${name}" is named twice.` });
    seen.add(name);
    if (!(ACCESS_RULES as readonly string[]).includes(table.access)) {
      problems.push({ path: `${path}.access`, message: `"${table.access}" is not an access rule. The rules are: ${ACCESS_RULES.join(', ')} (anyone; signed-in app users; only the row's own app user; the Sub-account's staff).` });
    }
    if (table.fields.length > MAX_FIELDS) problems.push({ path: `${path}.fields`, message: `A table has at most ${MAX_FIELDS} fields.` });
    const fields: TableDef['fields'] = [];
    const names = new Set<string>();
    table.fields.forEach((field, f) => {
      const at = `${path}.fields.${f}`;
      const fieldName = field.name.trim();
      const badName = nameProblem('field', fieldName);
      if (badName) problems.push({ path: `${at}.name`, message: badName });
      else if (RESERVED_FIELDS.includes(fieldName.toLowerCase())) problems.push({ path: `${at}.name`, message: `"${fieldName}" is kept for every row already (its id, owner and when it was added); choose another name.` });
      else if (names.has(fieldName)) problems.push({ path: `${at}.name`, message: `The field "${fieldName}" is named twice.` });
      names.add(fieldName);
      if (!(FIELD_TYPES as readonly string[]).includes(field.type)) problems.push({ path: `${at}.type`, message: `"${field.type}" is not a field type. The types are: ${FIELD_TYPES.join(', ')}.` });
      fields.push({ name: fieldName, type: field.type as FieldType });
    });
    tables.push({ name, fields, access: table.access as AccessRule });
  });
  return { tables, problems };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function typeProblem(type: FieldType, value: unknown): string | null {
  if (value === null) return null;
  switch (type) {
    case 'text':
      return typeof value === 'string' ? null : 'must be text';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'date':
      return typeof value === 'string' && DATE.test(value) && !Number.isNaN(Date.parse(value)) ? null : 'must be a date such as 2026-11-08';
    case 'datetime':
      return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /T/.test(value) ? null : 'must be a date and time such as 2026-11-08T09:30:00Z';
    case 'json':
      return null;
  }
}

export const MAX_PROBLEMS = 50;

export function checkValues(table: TableDef, values: Record<string, unknown>, path: string, problems: Problem[]): void {
  if (problems.length >= MAX_PROBLEMS) return;
  if (!fitsInRow(values)) {
    problems.push({ path, message: ROW_TOO_LARGE });
    return;
  }
  for (const [key, value] of Object.entries(values)) {
    if (problems.length >= MAX_PROBLEMS) return;
    const field = table.fields.find((f) => f.name === key);
    if (!field) {
      const known = table.fields.map((f) => f.name);
      problems.push({ path: `${path}.${key}`, message: `The table "${table.name}" has no field "${key}". ${known.length === 0 ? 'It has no fields yet.' : `Its fields are: ${known.join(', ')}.`}` });
      continue;
    }
    const wrong = typeProblem(field.type, value);
    if (wrong) problems.push({ path: `${path}.${key}`, message: `The field "${key}" ${wrong}.` });
  }
}

export const MAX_WRITTEN_OUT = 2 * MAX_ROW_BYTES;

export const ROW_TOO_LARGE = `A row's values take at most ${MAX_ROW_BYTES / 1024} KB as JSON, and ${MAX_WRITTEN_OUT / 1024} KB with every digit of their numbers written out.`;

export function fitsInRow(values: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(values)) <= MAX_ROW_BYTES;
}
