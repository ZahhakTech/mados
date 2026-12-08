// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CO, OWNER, R, companyLabel, done, fresh, freshDomain, poll, rest, type Company } from '../_support/crm.ts';
import type { Filter, In, Out } from '../contracts/shared.ts';

export async function count(h: Harness, expect: Expect, filter: Filter, options: { who?: string; trash?: boolean; subAccount?: string } = {}): Promise<number> {
  const page = await done(
    expect,
    rest(h, options.who ?? OWNER, options.subAccount ?? 'Acme'),
    CO.CompanyList,
    { filter, limit: 1, ...(options.trash ? { trash: true } : {}) },
    'counting Companies',
  );
  return page.count;
}

export async function ids(h: Harness, expect: Expect, filter: Filter, options: { who?: string; trash?: boolean; subAccount?: string } = {}): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(
      expect,
      rest(h, options.who ?? OWNER, options.subAccount ?? 'Acme'),
      CO.CompanyList,
      { filter, limit: 500, ...(options.trash ? { trash: true } : {}), ...(cursor ? { cursor } : {}) },
      'listing Companies',
    );
    out.push(...page.companies.map((c) => c.id));
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

export const byDomain = (domain: string): Filter => ({ field: 'domain', op: 'is', value: domain });
export const byTag = (tag: string): Filter => ({ field: 'tags', op: 'is', value: tag });

export async function linkTo(h: Harness, expect: Expect, contactId: string, companyId: string, labelName: string, who = 'Sam') {
  const label = await companyLabel(h, expect, labelName);
  return done(expect, rest(h, who), R.LinkAdd, { fromId: contactId, toId: companyId, labelId: label.id }, `linking as ${labelName}`);
}

export async function linked(h: Harness, expect: Expect, recordId: string, who = 'Sam'): Promise<{ id: string; label: string | null }[]> {
  return (await done(expect, rest(h, who), R.LinkList, { recordId }, 'reading the links')).links.map((l) => ({ id: l.other.id, label: l.label }));
}

export async function companySet(
  h: Harness,
  expect: Expect,
  n: number,
  tag: string,
  make: (i: number) => Partial<In<typeof CO.CompanyCreate>> = () => ({}),
): Promise<{ ids: string[]; filter: Filter }> {
  const filter = byTag(tag);
  const existing = await ids(h, expect, filter);
  if (existing.length === n) return { ids: existing, filter };
  if (existing.length) throw new Error(`the set ${tag} holds ${existing.length} Companies, not ${n}`);
  const owner = rest(h, OWNER);
  const made: string[] = [];
  for (let i = 0; i < n; i++) {
    made.push((await done(expect, owner, CO.CompanyCreate, { name: `${tag} ${i}`, domain: freshDomain(tag), tags: [tag], ...make(i) }, `adding Company ${i + 1} of ${n}`)).id);
  }
  return { ids: made, filter };
}

export function rows(n: number, prefix = fresh('imp').replace(/\s+/g, '').toLowerCase()): { prefix: string; rows: Record<string, string>[] } {
  return { prefix, rows: Array.from({ length: n }, (_, i) => ({ name: `${prefix} ${i}`, domain: `${prefix}-${i}.example` })) };
}

export type ImportJob = Out<typeof CO.ImportGet>;

export async function waitImport(expect: Expect, d: Driver, id: string): Promise<ImportJob> {
  return poll(async () => {
    const job = await done(expect, d, CO.ImportGet, { id, results: true }, 'reading the import');
    return job.status === 'finished' ? job : null;
  }, 'the Company import to finish');
}

export async function waitExport(expect: Expect, d: Driver, id: string): Promise<Out<typeof CO.ExportGet>> {
  return poll(async () => {
    const job = await done(expect, d, CO.ExportGet, { id }, 'reading the export');
    return job.status === 'finished' ? job : null;
  }, 'the Company export to finish');
}

export function addedIds(job: ImportJob): string[] {
  return (job.results ?? []).filter((r) => r.outcome === 'added').flatMap((r) => (r.companyId ? [r.companyId] : []));
}

export type { Company };
