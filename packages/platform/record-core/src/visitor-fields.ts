// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { canonicalJson, own, sameValue } from '@mados/shared';
import type { ClientBase } from 'pg';
import { contactMergeField, mergeKey } from './merge-fields.ts';
import type { Place } from './util.ts';

type Contact = Record<string, unknown>;

function fieldValues(contact: Contact): Map<string, unknown> {
  const values = new Map(Object.entries(contact).filter(([key]) => key !== 'fields'));
  const fields = own(contact, 'fields');
  if (fields && typeof fields === 'object') {
    for (const [key, value] of Object.entries(fields)) values.set(`fields.${key}`, value);
  }
  return values;
}

function fingerprint(place: Place, id: string, key: string, value: unknown): string {
  return createHash('sha256').update(canonicalJson([place.subAccountId, id, key, value])).digest('hex');
}

export async function rememberVisitorFields(db: ClientBase, place: Place, data: unknown, keys: readonly string[]): Promise<void> {
  if (!keys.length || !data || typeof data !== 'object') return;
  const contact = data as Contact;
  if (typeof contact['id'] !== 'string') return;
  const id = contact['id'];
  const values = fieldValues(contact);
  const marked = [...new Set(keys)].filter((key) => values.has(key) && values.get(key) != null && values.get(key) !== '');
  if (!marked.length) return;
  await db.query(
    `INSERT INTO contact_visitor_field_values (sub_account_id, account_id, contact_id, field_key, fingerprint)
     SELECT $1, $2, $3, k, d FROM unnest($4::text[], $5::text[]) AS v(k,d) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, id, marked, marked.map((key) => fingerprint(place, id, key, values.get(key)))],
  );
}

export async function visitorFieldsOf(db: ClientBase, place: Place, contact: Contact): Promise<ReadonlySet<string>> {
  const id = contact['id'];
  if (typeof id !== 'string') return new Set();
  const values = fieldValues(contact);
  const matches = new Map<string, string[]>();
  const lookFor = (key: string, value: unknown, names: string[]) => {
    if (value == null || value === '') return;
    const digest = fingerprint(place, id, key, value);
    matches.set(digest, [...(matches.get(digest) ?? []), ...names]);
  };
  for (const [key, value] of values) lookFor(key, value, [key]);
  for (const single of ['email', 'phone']) {
    const plural = `${single}s`;
    const list = values.get(plural);
    if (Array.isArray(list)) {
      for (const item of list) if (item && typeof item === 'object') lookFor(single, own(item as Contact, 'value'), [plural]);
    }
  }
  const result = await db.query<{ fingerprint: string }>(
    `SELECT fingerprint FROM contact_visitor_field_values WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND fingerprint = ANY($4::text[])`,
    [place.subAccountId, place.accountId, id, [...matches.keys()]],
  );
  return new Set(result.rows.flatMap((row) => matches.get(row.fingerprint) ?? []));
}

export function visitorMergeField(contact: Contact, marked: ReadonlySet<string>, name: string): boolean {
  if (!marked.size || !(name.startsWith('contact.') || name.startsWith('record.'))) return false;
  const part = name.slice(name.indexOf('.') + 1);
  if (name === 'record.fields') return [...marked].some((key) => key.startsWith('fields.'));
  const custom = own(contact, 'fields');
  const fields = custom && typeof custom === 'object' ? custom as Contact : {};
  if (name.startsWith('record.fields.')) {
    const exact = part.slice('fields.'.length);
    if (own(fields, exact) !== undefined) return marked.has(`fields.${exact}`);
  } else if (name.startsWith('record.') && own(contact, part) != null) {
    return marked.has(part);
  }
  const standard = contactMergeField(name);
  if (standard?.name === 'contact.name') return marked.has('firstName') || marked.has('lastName');
  const city = contact['city'];
  if (standard?.name === 'contact.city' && (typeof city !== 'string' || !city.trim())) return marked.has('address');
  if (standard !== undefined) return marked.has(standard.key);
  const key = mergeKey(part.startsWith('fields.') ? part.slice('fields.'.length) : part);
  const selected = Object.keys(fields).find((field) => mergeKey(field) === key);
  return selected !== undefined && marked.has(`fields.${selected}`);
}

export async function carryVisitorFields(
  db: ClientBase, sourcePlace: Place, source: Contact, destinationPlace: Place, destination: Contact,
): Promise<void> {
  const marked = await visitorFieldsOf(db, sourcePlace, source);
  if (!marked.size) return;
  const from = fieldValues(source);
  const to = fieldValues(destination);
  const kept = [...marked].filter((key) => to.has(key) && sameValue(from.get(key), to.get(key)));
  await rememberVisitorFields(db, destinationPlace, destination, kept);
}
