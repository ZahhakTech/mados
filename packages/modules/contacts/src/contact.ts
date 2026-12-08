// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  applyValues,
  bumpVersions,
  checkRequired,
  defaultOwner,
  ensureTags,
  findRecords,
  hiddenKeys,
  json,
  loadFields,
  invalid,
  notFound,
  placeOf,
  recordFollowOns,
  recordLines,
  requirePlanRoom,
  saveStates,
  tagNames,
  visibleRecord,
  type FieldDef,
  type Place,
  type RecordInfo,
  stateOf,
  type Attachments,
  type SharedState,
  type TagRow,
} from '@mados/record-core';
import { sameValue, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { refuseDuplicates, type Settings } from './rules.ts';
import type { AttributionValue } from './schemas.ts';
import { KIND, emptyState, insertContact, loadRows, logContact, typedOf, withoutHidden, writeTyped, type ContactHandle, type ContactRow, type Typed } from './store.ts';
import { checkedAddress, checkedDate, checkedList, checkedTimeZone, checkedValue, primaryOf, text, type PostalAddress, type ValueKind } from './values.ts';

export function logNewTag(context: ToolContext, tag: TagRow): void {
  context.activity.change({
    recordKind: 'tag',
    recordId: tag.id,
    before: null,
    after: json({ id: tag.id, name: tag.name, color: tag.color, category: tag.category, deletedAt: tag.deletedAt }),
    versionBefore: null,
    versionAfter: tag.version,
  });
}

export async function visibleContact(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<{ record: RecordInfo; row: ContactRow }> {
  const db = context.db as ClientBase;
  const record = await visibleRecord(context, place, id, options);
  if (record.kind !== KIND) throw notFound();
  const row = (await loadRows(db, place, [id], options.lock)).get(id);
  if (!row || row.erasedAt !== null) throw notFound();
  return { record, row };
}

export async function matchedContact(context: ToolContext, place: Place, id: string): Promise<{ record: RecordInfo; row: ContactRow }> {
  const db = context.db as ClientBase;
  const record = (await findRecords(db, place, [id], { lock: true })).get(id);
  if (!record || record.deletedAt !== null || record.kind !== KIND) throw notFound();
  const row = (await loadRows(db, place, [id], true)).get(id);
  if (!row || row.erasedAt !== null) throw notFound();
  return { record, row };
}

export const CONTACT_CREATE_TABLES = ['records', 'contacts', 'contact_values', 'record_state', 'record_tags', 'tags', 'custom_field_index'] as const;

export interface NewContactInput {
  firstName?: string | undefined;
  lastName?: string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  emails?: Parameters<typeof checkedList>[1] | undefined;
  phones?: Parameters<typeof checkedList>[1] | undefined;
  dnd?: readonly string[] | undefined;
  type?: 'lead' | 'customer' | undefined;
  city?: string | undefined;
  companyName?: string | undefined;
  dateOfBirth?: string | undefined;
  address?: PostalAddress | undefined;
  timeZone?: string | undefined;
  source?: string | undefined;
  handle?: ContactHandle | undefined;
}

export function newTyped(input: NewContactInput, path = '', country?: string): Typed {
  const at = (field: string) => `${path}${field}`;
  const addresses = (kind: 'email' | 'phone', single: string | undefined, list: Parameters<typeof checkedList>[1] | undefined) => {
    if (list !== undefined) {
      if (single !== undefined) throw invalid(at(kind), `Give ${kind} or ${kind}s, not both.`);
      return checkedList(kind, list, [], at(`${kind}s`), country);
    }
    const value = text(single);
    return value === null ? [] : [{ value: checkedValue(kind, value, at(kind), country), label: null, primary: true }];
  };
  const emails = addresses('email', input.email, input.emails);
  const phones = addresses('phone', input.phone, input.phones);
  const firstName = (input.firstName ?? '').trim();
  if (firstName === '' && text(input.lastName) === null && emails.length === 0 && phones.length === 0 && input.handle === undefined) {
    const message = 'A Contact needs a name, an email or a phone.';
    throw new ToolError({ code: 'invalid_input', message, fields: [{ path: at('firstName'), message }, { path: at('email'), message }, { path: at('phone'), message }] });
  }
  const dob = text(input.dateOfBirth);
  const zone = text(input.timeZone);
  return {
    firstName: firstName === '' ? null : firstName,
    lastName: text(input.lastName),
    email: primaryOf(emails),
    phone: primaryOf(phones),
    emails,
    phones,
    handles: input.handle === undefined ? [] : [{ channel: input.handle.channel, value: input.handle.value }],
    type: input.type ?? 'lead',
    city: text(input.city),
    companyName: text(input.companyName),
    dateOfBirth: dob === null ? null : checkedDate(dob, at('dateOfBirth')),
    photoFileId: null,
    address: input.address === undefined ? null : checkedAddress(input.address, at('address')),
    timeZone: zone === null ? null : checkedTimeZone(zone, at('timeZone')),
    source: text(input.source),
    dnd: [...new Set(input.dnd)],
  };
}

export function valuesOf(t: Pick<Typed, 'emails' | 'phones'>, paths: (kind: ValueKind, index: number) => string): { kind: ValueKind; value: string; path: string }[] {
  return [...t.emails.map((v, i) => ({ kind: 'email' as const, value: v.value, path: paths('email', i) })), ...t.phones.map((v, i) => ({ kind: 'phone' as const, value: v.value, path: paths('phone', i) }))];
}

export interface Extras {
  ownerId?: string | null | undefined;
  tags?: readonly string[] | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
  attribution?: { [K in keyof AttributionValue]?: AttributionValue[K] | undefined } | undefined;
}

export async function replayedContact<T extends { id: string; fields: Record<string, unknown> }>(context: ToolContext, saved: T): Promise<T> {
  const place = placeOf(context.tenant);
  await visibleContact(context, place, saved.id, { trash: true });
  const { hidden } = await fieldsFor(context, context.db as ClientBase, place);
  return { ...withoutHidden(saved, hidden), fields: Object.fromEntries(Object.entries(saved.fields).filter(([key]) => !hidden.has(key))) };
}

export async function fieldsFor(context: ToolContext, db: ClientBase, place: Place): Promise<{ defs: FieldDef[]; hidden: Set<string> }> {
  const defs = await loadFields(db, place, KIND);
  return { defs, hidden: hiddenKeys(defs, context.visibility) };
}

export const LINK_BATCH = 1000;

export async function linkToCompanies(context: ToolContext, contactIds: readonly string[], key = 'contacts'): Promise<void> {
  if (contactIds.length === 0) return;
  const pass = (code: string) => code === 'invalid_input' || code === 'forbidden' || code === 'not_found';
  const setting = await context.tools.call('companies.settings.get', {});
  if (!setting.ok) {
    if (pass(setting.error.code)) return;
    throw new ToolError(setting.error);
  }
  if ((setting.data as { autoLink?: unknown }).autoLink !== true) return;
  for (let start = 0; start < contactIds.length; start += LINK_BATCH) {
    const later = start === 0 && contactIds.length > LINK_BATCH ? { later: contactIds.slice(LINK_BATCH) } : {};
    const linked = await context.tools.call('companies.contacts.link', { contactIds: contactIds.slice(start, start + LINK_BATCH), ...later }, { key: `auto-link:${key}:${start}` });
    if (!linked.ok && !pass(linked.error.code)) throw new ToolError(linked.error);
  }
}

export async function addContact(context: ToolContext, db: ClientBase, place: Place, typed: Typed, extras: Extras, path = ''): Promise<string> {
  const kind = context.tenant.principal.kind;
  if (kind !== 'visitor' && kind !== 'provider') await requirePlanRoom(context, 'contact', `${path}firstName`);
  const { defs, hidden } = await fieldsFor(context, db, place);
  const fields = applyValues(defs, {}, extras.fields ?? {}, hidden, `${path}fields`);
  checkRequired(defs, fields, `${path}fields`);
  const names = tagNames(extras.tags ?? [], `${path}tags`);
  const id = uuidv7();
  await insertContact(db, place, id, typed);
  if (extras.attribution !== undefined) {
    const a = extras.attribution;
    const first = { source: a.source ?? null, medium: a.medium ?? null, campaign: a.campaign ?? null, term: a.term ?? null, content: a.content ?? null };
    await db.query('UPDATE contacts SET attribution = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, JSON.stringify(first)]);
  }
  let version = 1;
  const shared = emptyState();
  shared.ownerId = extras.ownerId ?? defaultOwner(context);
  shared.fields = fields;
  if (shared.ownerId !== null || names.length > 0 || Object.keys(fields).length > 0) {
    const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
    shared.tagIds = [...new Set(tags.map((t) => t.id))].sort();
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error('a new Contact has no identity row');
    const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
    version = lines.find((l) => l.recordId === id)?.versionAfter ?? version;
    recordFollowOns(context, lines, [id]);
  }
  logContact(context, id, null, { typed, shared, version });
  context.activity.event({ type: 'contacts.created', schemaVersion: 1, recordKind: KIND, recordId: id, data: { contactId: id, source: typed.source } });
  return id;
}

export async function saveContact(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  current: { record: RecordInfo; row: ContactRow },
  typed: Typed,
  shared: SharedState,
  defs: readonly FieldDef[],
  attached?: { before: Attachments; after: Attachments },
): Promise<number | null> {
  const { record, row } = current;
  const before = typedOf(row);
  const typedChanged = !sameValue(before, typed) || attached !== undefined;
  const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
  if (!typedChanged && lines.length === 0) return null;
  let version = lines.find((l) => l.recordId === record.id)?.versionAfter ?? null;
  if (version === null) version = (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
  if (typedChanged) {
    await writeTyped(db, place, record.id, typed);
    recordFollowOns(context, lines, [record.id]);
    logContact(
      context,
      record.id,
      { typed: before, shared: stateOf(record), version: record.version, ...(attached ? { attached: attached.before } : {}) },
      { typed, shared, version, ...(attached ? { attached: attached.after } : {}) },
    );
  } else {
    recordLines(context, lines);
  }
  return version;
}

export async function checkNewValues(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  before: Pick<Typed, 'emails' | 'phones'>,
  after: Typed,
  paths: (kind: ValueKind, index: number) => string,
  self: readonly string[],
  settings?: Settings,
): Promise<void> {
  const known = new Set([...before.emails.map((v) => `email:${v.value}`), ...before.phones.map((v) => `phone:${v.value}`)]);
  const fresh = valuesOf(after, paths).filter((v) => !known.has(`${v.kind}:${v.value}`));
  await refuseDuplicates(context, db, place, fresh, self, settings);
}

export function refuseNoValue(t: Pick<Typed, 'firstName' | 'lastName' | 'emails' | 'phones' | 'handles'>, path = ''): void {
  if ((t.firstName ?? '').trim() === '' && (t.lastName ?? '').trim() === '' && t.emails.length === 0 && t.phones.length === 0 && t.handles.length === 0) {
    const message = 'A Contact needs a name, an email or a phone; keep at least one.';
    throw new ToolError({ code: 'invalid_input', message, fields: [{ path: `${path}email`, message }, { path: `${path}phone`, message }] });
  }
}
