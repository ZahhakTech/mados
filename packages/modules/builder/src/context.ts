// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canonicalMergeField, contactMergeField, contactPhoneCountry, contactPhoneField, mergeFieldsIn, mergeKey, mergeText, notFound, phoneAt, phoneCountry, senderMergeField, senderMergeValues, type MergeSpot, type Place } from '@mados/record-core';
import { resolveTokens, type BrandTheme, type FieldValue, type Fill, type Tokens } from '@mados/pages';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Styles } from './store.ts';
import { own } from '@mados/shared';

export function printValueKey(field: string, spot?: MergeSpot): string {
  const name = canonicalMergeField(field);
  if (spot?.inQuery) return `query:${name}`;
  if (spot?.inLink || spot?.asData) return `link:${name}`;
  return name;
}

export async function tokensFor(context: ToolContext, styles: Styles | null): Promise<Tokens> {
  const theme = await context.tools.call('brands.theme.get', {});
  return resolveTokens(theme.ok ? (theme.data as BrandTheme) : null, styles?.tokens ?? {});
}

type RecordKind = 'contact' | 'company' | 'opportunity';
const READERS: Readonly<Record<RecordKind, string>> = { contact: 'contacts.get', company: 'companies.get', opportunity: 'opportunities.get' };

const STANDARD: Readonly<Record<'company' | 'opportunity', readonly string[]>> = {
  company: ['name', 'domain', 'phone', 'email', 'city'],
  opportunity: ['name', 'status', 'value', 'source'],
};

interface FieldDef {
  key: string;
  name: string;
  type: string;
}

export interface RenderRecords {
  contact?: string | undefined;
  company?: string | undefined;
  opportunity?: string | undefined;
}

const camel = (name: string) => name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
const label = (name: string) => {
  const words = name.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const readable = mergeText;

function dataAt(data: unknown, path: readonly string[]): unknown {
  let at: unknown = data;
  for (const part of path) {
    if (at === null || typeof at !== 'object') return undefined;
    at = own(at as Record<string, unknown>, part);
  }
  return at;
}

export interface RenderInputs {
  records?: RenderRecords | undefined;
  title?: string | undefined;
  values?: Readonly<Record<string, string>> | undefined;
  data?: unknown;
  kinds?: ReadonlySet<string>;
  fields?: readonly string[];
}

export function kindsIn(value: unknown): Set<string> {
  return new Set([...JSON.stringify(value).matchAll(/\b(contact|company|opportunity|record)\./g)].map((m) => (m[1] === 'record' ? 'contact' : (m[1] ?? ''))));
}

export function fieldsIn(value: unknown): string[] {
  return mergeFieldsIn(JSON.stringify(value));
}

export interface Reader {
  fill: Fill;
  field(path: string): Promise<FieldValue | null>;
}

function kindOf(namespace: string): RecordKind | null {
  if (namespace === 'contact' || namespace === 'record') return 'contact';
  if (namespace === 'company' || namespace === 'opportunity') return namespace;
  return null;
}

export async function readerFor(context: ToolContext, db: ClientBase, place: Place, inputs: RenderInputs): Promise<Reader> {
  const records = new Map<RecordKind, Record<string, unknown>>();
  for (const kind of ['contact', 'company', 'opportunity'] as const) {
    const id = inputs.records?.[kind];
    if (id === undefined) continue;
    const result = await context.tools.call(READERS[kind], { id }, { key: `${kind}:${id}` });
    if (!result.ok) {
      if (result.error.code === 'not_found') throw notFound();
      throw new ToolError(result.error);
    }
    records.set(kind, result.data as Record<string, unknown>);
  }
  const defs = new Map<RecordKind, FieldDef[]>();
  for (const kind of ['contact', 'company', 'opportunity'] as const) {
    if (inputs.kinds && !inputs.kinds.has(kind)) continue;
    const result = await context.tools.call('custom-fields.list', { kind }, { key: `fields:${kind}` });
    const fields = result.ok ? ((result.data as { fields?: FieldDef[] }).fields ?? []) : [];
    defs.set(kind, fields);
  }
  const sender = await senderMergeValues(context, db, place, inputs.fields);
  const country = records.has('contact') ? (inputs.fields === undefined ? await phoneCountry(db, place) : await contactPhoneCountry(db, place, inputs.fields)) : undefined;
  const given = new Map(Object.entries(inputs.values ?? {}).map(([k, v]) => [canonicalMergeField(k), v]));

  const defOf = (kind: RecordKind, name: string) => (defs.get(kind) ?? []).find((d) => mergeKey(d.key) === mergeKey(name.replace(/^fields\./i, '')));

  const recordValue = (kind: RecordKind, field: string, name: string): { value: unknown; label: string; type?: string } | undefined => {
    const record = records.get(kind);
    if (kind === 'contact') {
      const standard = contactMergeField(field);
      if (standard) return record ? { value: standard.read(record), label: label(mergeKey(name)) } : undefined;
    } else if (STANDARD[kind].includes(mergeKey(name))) {
      return record ? { value: record[camel(mergeKey(name))], label: label(mergeKey(name)) } : undefined;
    }
    const def = defOf(kind, name);
    if (!def) return undefined;
    const fields = (record?.['fields'] ?? {}) as Record<string, unknown>;
    return { value: record ? fields[def.key] : undefined, label: def.name, type: def.type };
  };

  const parts = (field: string) => {
    const [namespace = '', ...rest] = field.trim().split('.');
    return { namespace: namespace.toLowerCase(), rest };
  };

  const fill: Fill = {
    value(field, spot) {
      const direct = given.get(printValueKey(field, spot)) ?? given.get(canonicalMergeField(field));
      if (direct !== undefined) return direct;
      const { namespace, rest } = parts(field);
      const name = rest.join('.');
      const kind = kindOf(namespace);
      if (kind !== null) {
        const found = recordValue(kind, field, name);
        if (kind === 'contact' && country !== undefined && typeof found?.value === 'string' && contactPhoneField(field)) return phoneAt(found.value, spot, country);
        return found === undefined ? undefined : readable(found.value, found.type);
      }
      if (namespace === 'data') return readable(dataAt(inputs.data, rest));
      return sender(field, spot);
    },
    known(field) {
      const { namespace, rest } = parts(field);
      const name = rest.join('.');
      const kind = kindOf(namespace);
      if (kind === 'contact') return contactMergeField(field) !== undefined || defOf(kind, name) !== undefined;
      if (kind !== null) return rest.length === 1 && (STANDARD[kind].includes(mergeKey(name)) || defOf(kind, name) !== undefined);
      if (namespace === 'data') return rest.length > 0;
      return senderMergeField(field) !== undefined;
    },
  };

  return {
    fill,
    field(path) {
      const { namespace, rest } = parts(path);
      const name = rest.join('.');
      const kind = kindOf(namespace);
      if (kind !== null) {
        const found = recordValue(kind, path, name);
        const direct = given.get(canonicalMergeField(path));
        if (direct !== undefined) return Promise.resolve(direct === '' ? null : { label: found?.label ?? label(mergeKey(name)), value: direct });
        const value = found === undefined ? null : readable(found.value, found.type);
        return Promise.resolve(found === undefined || value === null || value === '' ? null : { label: found.label, value });
      }
      if (namespace === 'data') {
        const value = readable(dataAt(inputs.data, rest));
        return Promise.resolve(value === null || value === '' ? null : { label: label(rest.at(-1) ?? 'value'), value });
      }
      const value = fill.value(path);
      return Promise.resolve(value === null || value === undefined || value === '' ? null : { label: label(name || namespace), value });
    },
  };
}
