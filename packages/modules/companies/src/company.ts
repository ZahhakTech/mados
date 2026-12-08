// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  applyValues,
  bumpVersions,
  canSee,
  checkRequired,
  defaultOwner,
  ensureTags,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  notFound,
  one,
  placeOf,
  recordLines,
  requireStaff,
  saveStates,
  stateOf,
  tagNames,
  visibleRecord,
  type FieldDef,
  type Place,
  type RecordInfo,
  type SharedState,
  type TagRow,
} from '@mados/record-core';
import { sameValue, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { KIND, emptyState, insertCompanies, loadRows, logCompany, typedOf, withoutHidden, writeTyped, type CompanyRow, type Typed } from './store.ts';
import { checkedAddress, checkedDomain, checkedEmail, checkedPhone, text } from './values.ts';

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

export async function visibleCompany(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<{ record: RecordInfo; row: CompanyRow }> {
  const record = await visibleRecord(context, place, id, options);
  if (record.kind !== KIND) throw notFound();
  const row = (await loadRows(context.db as ClientBase, place, [id], options.lock)).get(id);
  if (!row) throw notFound();
  return { record, row };
}

export const NAME_MAX = 300;

export interface NewCompanyInput {
  name: string;
  domain?: string | undefined;
  phone?: string | undefined;
  email?: string | undefined;
  city?: string | undefined;
  address?: { lines?: string[] | undefined; region?: string | null | undefined; postalCode?: string | null | undefined; country?: string | null | undefined } | undefined;
}

export function newTyped(input: NewCompanyInput, path = '', country?: string): Typed {
  const at = (field: string) => `${path}${field}`;
  const name = input.name.trim();
  if (name === '') throw invalid(at('name'), 'A Company needs a name.');
  if (name.length > NAME_MAX) throw invalid(at('name'), `A Company's name has at most ${NAME_MAX} characters.`);
  const domain = text(input.domain);
  const phone = text(input.phone);
  const email = text(input.email);
  return {
    name,
    domain: domain === null ? null : checkedDomain(domain, at('domain')),
    phone: phone === null ? null : checkedPhone(phone, at('phone'), country),
    email: email === null ? null : checkedEmail(email, at('email')),
    city: text(input.city),
    address: input.address === undefined ? null : checkedAddress(input.address, null, at('address')),
    autoCreated: false,
  };
}

export async function domainHolder(db: ClientBase, place: Place, domain: string, self: readonly string[] = []): Promise<string | null> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('companies.domain:' || $1 || ':' || $2, 0))`, [place.subAccountId, domain]);
  const found = await one<{ id: string }>(
    db,
    `SELECT c.id FROM companies c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id AND r.deleted_at IS NULL
     WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.domain = $3 AND NOT (c.id = ANY ($4::uuid[])) LIMIT 1`,
    [place.subAccountId, place.accountId, domain, [...self]],
  );
  return found?.id ?? null;
}

export async function clashMessage(context: ToolContext, place: Place, holder: string, domain: string): Promise<string> {
  const db = context.db as ClientBase;
  const record = (await findRecords(db, place, [holder])).get(holder);
  if (record && canSee(context, record)) {
    const row = (await loadRows(db, place, [holder])).get(holder);
    return `Another Company of this Sub-account, ${row?.name ?? 'a Company'} (${holder}), already has the domain ${domain}.`;
  }
  return `Another Company of this Sub-account already has the domain ${domain}.`;
}

export async function refuseDomainClash(context: ToolContext, place: Place, domain: string | null, self: readonly string[] = [], path = 'domain'): Promise<void> {
  if (domain === null) return;
  const holder = await domainHolder(context.db as ClientBase, place, domain, self);
  if (holder !== null) throw invalid(path, await clashMessage(context, place, holder, domain));
}

export async function refuseDomainClashesAfterUndo(context: ToolContext, place: Place, items: readonly { recordId: string }[]): Promise<void> {
  const db = context.db as ClientBase;
  const ids = [...new Set(items.map((i) => i.recordId))].sort();
  const records = await findRecords(db, place, ids);
  const companies = await loadRows(db, place, ids);
  for (const id of ids) {
    const row = companies.get(id);
    if (records.get(id)?.deletedAt !== null || !row || row.domain === null) continue;
    const holder = await domainHolder(db, place, row.domain, [id]);
    if (holder !== null) throw invalid('entryId', `This change cannot be undone: ${await clashMessage(context, place, holder, row.domain)}`);
  }
}

export async function replayedCompany<T extends { id: string; fields: Record<string, unknown> }>(context: ToolContext, saved: T): Promise<T> {
  const place = placeOf(context.tenant);
  await visibleCompany(context, place, saved.id, { trash: true });
  const { hidden } = await fieldsFor(context, context.db as ClientBase, place);
  return { ...withoutHidden(saved, hidden), fields: Object.fromEntries(Object.entries(saved.fields).filter(([key]) => !hidden.has(key))) };
}

export async function fieldsFor(context: ToolContext, db: ClientBase, place: Place): Promise<{ defs: FieldDef[]; hidden: Set<string> }> {
  const defs = await loadFields(db, place, KIND);
  return { defs, hidden: hiddenKeys(defs, context.visibility) };
}

export interface Extras {
  ownerId?: string | null | undefined;
  tags?: readonly string[] | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
}

export async function addCompany(context: ToolContext, db: ClientBase, place: Place, typed: Typed, extras: Extras, path = ''): Promise<string> {
  const { defs, hidden } = await fieldsFor(context, db, place);
  const fields = applyValues(defs, {}, extras.fields ?? {}, hidden, `${path}fields`);
  checkRequired(defs, fields, `${path}fields`);
  const names = tagNames(extras.tags ?? [], `${path}tags`);
  if (extras.ownerId !== undefined && extras.ownerId !== null) await requireStaff(db, place, extras.ownerId, `${path}ownerId`);
  const id = uuidv7();
  await insertCompanies(db, place, [{ id, typed }]);
  let version = 1;
  const shared = emptyState();
  shared.ownerId = extras.ownerId ?? defaultOwner(context);
  shared.fields = fields;
  if (shared.ownerId !== null || names.length > 0 || Object.keys(fields).length > 0) {
    const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
    shared.tagIds = [...new Set(tags.map((t) => t.id))].sort();
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error('a new Company has no identity row');
    const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
    version = lines[0]?.versionAfter ?? version;
  }
  logCompany(context, id, null, { typed, shared, version });
  context.activity.event({ type: 'companies.created', schemaVersion: 1, recordKind: KIND, recordId: id, data: { companyId: id, domain: typed.domain } });
  return id;
}

export async function saveCompany(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  current: { record: RecordInfo; row: CompanyRow },
  typed: Typed,
  shared: SharedState,
  defs: readonly FieldDef[],
): Promise<number | null> {
  const { record, row } = current;
  const before = typedOf(row);
  const typedChanged = !sameValue(before, typed);
  const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
  if (!typedChanged && lines.length === 0) return null;
  let version = lines[0]?.versionAfter ?? null;
  if (version === null) version = (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
  if (typedChanged) {
    await writeTyped(db, place, record.id, typed);
    logCompany(context, record.id, { typed: before, shared: stateOf(record), version: record.version }, { typed, shared, version });
  } else {
    recordLines(context, lines);
  }
  return version;
}
