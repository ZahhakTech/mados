// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, R, X, call, crmRights, done, fresh, poll, rest, shaped, type CustomObject, type RoleSpec } from '../_support/crm.ts';
import type { Filter, In, Out } from '../contracts/shared.ts';

export function assignedOn(o: CustomObject): RoleSpec {
  return { rights: crmRights(o.rightsModule), onlyAssigned: true };
}

export function hidesBudget(o: CustomObject): RoleSpec {
  return { rights: crmRights(o.rightsModule), hiddenFields: ['budget'] };
}

export type Label = Out<typeof R.LinkLabelCreate>;

export async function sellerLabel(h: Harness, expect: Expect, o: CustomObject): Promise<Label> {
  const admin = rest(h, ADMIN);
  const input: In<typeof R.LinkLabelCreate> = { name: 'seller', otherName: 'property', fromKind: 'contact', toKind: o.kind };
  const first = await call(admin, R.LinkLabelCreate, input);
  if (first.ok) return shaped(expect, R.LinkLabelCreate, first, 'adding the seller label');
  return done(expect, admin, R.LinkLabelCreate, { ...input, name: fresh('seller') }, 'adding a seller label');
}

export async function link(h: Harness, expect: Expect, contactId: string, recordId: string, label: Label, d: Driver = rest(h, 'Sam')) {
  return done(expect, d, R.LinkAdd, { fromId: contactId, toId: recordId, labelId: label.id }, 'linking a Contact to the property');
}

export async function linksOf(h: Harness, expect: Expect, recordId: string, who = 'Sam'): Promise<[string, string | null][]> {
  return (await done(expect, rest(h, who), R.LinkList, { recordId }, 'listing links')).links.map((l) => [l.other.id, l.label]);
}

export async function count(h: Harness, expect: Expect, o: CustomObject, options: { who?: string; filter?: Filter; trash?: boolean; subAccount?: string } = {}): Promise<number> {
  const d = rest(h, options.who ?? 'Admin of Harbor', options.subAccount ?? 'Acme');
  const page = await done(
    expect,
    d,
    X.RecordList,
    { objectId: o.id, limit: 1, ...(options.filter ? { filter: options.filter } : {}), ...(options.trash ? { trash: true } : {}) },
    'counting the Records',
  );
  return page.count;
}

export async function allRecords(h: Harness, expect: Expect, o: CustomObject, options: { who?: string; filter?: Filter; trash?: boolean } = {}): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(
      expect,
      rest(h, options.who ?? 'Sam'),
      X.RecordList,
      { objectId: o.id, limit: 500, ...(options.filter ? { filter: options.filter } : {}), ...(options.trash ? { trash: true } : {}), ...(cursor ? { cursor } : {}) },
      'listing the Records',
    );
    ids.push(...page.records.map((r) => r.id));
    if (!page.cursor) return ids;
    cursor = page.cursor;
  }
}

export async function menu(h: Harness, expect: Expect, trash = false): Promise<CustomObject[]> {
  return (await done(expect, rest(h, ADMIN), X.ObjectList, trash ? { trash: true } : {}, 'reading the menu')).objects;
}

export async function noObjects(h: Harness, expect: Expect): Promise<void> {
  for (const o of await menu(h, expect)) await done(expect, rest(h, ADMIN), X.ObjectDelete, { id: o.id }, `clearing ${o.plural}`);
}

let files = 0;

export async function runImport(expect: Expect, d: Driver, input: Omit<In<typeof X.ImportStart>, 'fileName'>): Promise<Out<typeof X.ImportGet>> {
  const job = await done(expect, d, X.ImportStart, { fileName: `properties-${++files}.csv`, ...input }, 'starting the import');
  return poll(async () => {
    const read = await done(expect, d, X.ImportGet, { id: job.id, results: true }, 'reading the import');
    return read.status === 'finished' ? read : null;
  }, 'the import to finish');
}

export function addedIds(job: Out<typeof X.ImportGet>): string[] {
  return (job.results ?? []).filter((r) => r.outcome === 'added').flatMap((r) => (r.recordId ? [r.recordId] : []));
}
