// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { isRecordVisible } from '../../packages/platform/tools/src/visibility.ts';
import { CO } from '../_support/crm.ts';
import type { Condition, Filter, Out } from '../contracts/shared.ts';

type Company = Out<typeof CO.CompanyGet>;
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const COMMON = { caps: {}, spends: false, principals: PRINCIPALS, sensitive: false, consent: false, exposure: 'all', copy: NOT_COPIED } as const;
const READ = { ...COMMON, scope: 'sub-account', tables: [], actionClass: 'read', undo: { none: 'Reads change nothing.' } } as const;

function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

function matches(company: Company, filter: Filter | undefined): boolean {
  if (filter === undefined) return true;
  if ('all' in filter) return filter.all.every((f) => matches(company, f));
  if ('any' in filter) return filter.any.some((f) => matches(company, f));
  const condition: Condition = filter;
  const value = (company as unknown as Record<string, unknown>)[condition.field];
  if (condition.op === 'is') return value === condition.value;
  if (condition.op === 'not_empty') return value !== null && value !== undefined;
  return true;
}

export function fakeCompanies(flaw: 'none' | 'keeps-www' = 'none'): ToolFactory {
  return () => {
    const bySubAccount = new Map<string, Map<string, Company>>();
    const order = new Map<string, number>();
    let next = 0;
    const bucket = (subAccountId: string | null) => {
      const key = subAccountId ?? '';
      let found = bySubAccount.get(key);
      if (!found) bySubAccount.set(key, (found = new Map()));
      return found;
    };
    const assignment = (c: Company) => ({ ownerIds: c.ownerId ? [c.ownerId] : [], followerIds: c.followerIds });
    const domainOf = (input: string) => {
      const host = input.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0] ?? '';
      return flaw === 'keeps-www' ? host : host.replace(/^www\./, '');
    };

    const create = defineTool({
      ...COMMON,
      name: CO.CompanyCreate.name,
      title: 'Add a Company (proof fake)',
      description: 'Adds a Company in memory.',
      input: CO.CompanyCreate.input,
      output: CO.CompanyCreate.output,
      scope: 'sub-account',
      tables: ['companies'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no trash.' },
      permission: { module: 'companies', action: 'create' },
      examples: [{ name: 'Northwind' }],
      handler: (input, context) => {
        const companies = bucket(context.tenant.subAccountId);
        const domain = input.domain === undefined ? null : domainOf(input.domain);
        const clash = domain === null ? undefined : [...companies.values()].find((c) => c.deletedAt === null && c.domain === domain);
        if (clash) {
          const named = isRecordVisible(context.visibility, assignment(clash)) ? ` (${clash.name}, ${clash.id})` : '';
          throw invalid('domain', `A Company with the domain ${domain} exists${named}.`);
        }
        const company: Company = {
          id: uuidv7(),
          version: 1,
          name: input.name,
          domain,
          phone: input.phone ?? null,
          email: input.email ?? null,
          city: input.city ?? null,
          address: null,
          ownerId: input.ownerId ?? null,
          followerIds: [],
          tags: [],
          fields: input.fields ?? {},
          contactCount: 0,
          autoCreated: false,
          createdAt: new Date().toISOString(),
          deletedAt: null,
        };
        companies.set(company.id, company);
        order.set(company.id, ++next);
        context.activity.change({ recordKind: 'company', recordId: company.id, before: null, after: JSON.parse(JSON.stringify(company)) as never, versionBefore: null, versionAfter: 1 });
        return Promise.resolve(company);
      },
    });

    const get = defineTool({
      ...READ,
      name: CO.CompanyGet.name,
      title: 'Get a Company (proof fake)',
      description: 'Reads a Company from memory.',
      input: CO.CompanyGet.input,
      output: CO.CompanyGet.output,
      permission: { module: 'companies', action: 'view' },
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = bucket(context.tenant.subAccountId).get(input.id);
        if (!found || found.deletedAt !== null || !isRecordVisible(context.visibility, assignment(found))) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        return Promise.resolve(found);
      },
    });

    const list = defineTool({
      ...READ,
      name: CO.CompanyList.name,
      title: 'List Companies (proof fake)',
      description: 'Lists Companies from memory.',
      input: CO.CompanyList.input,
      output: CO.CompanyList.output,
      permission: { module: 'companies', action: 'view' },
      examples: [{}],
      handler: (input, context) => {
        const all = [...bucket(context.tenant.subAccountId).values()].filter(
          (c) => (input.trash ? c.deletedAt !== null : c.deletedAt === null) && isRecordVisible(context.visibility, assignment(c)) && matches(c, input.filter),
        );
        const newest = input.sort?.[0]?.field === 'createdAt' && input.sort[0].direction === 'desc';
        all.sort((a, b) => ((order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)) * (newest ? -1 : 1));
        return Promise.resolve({ companies: all.slice(0, input.limit ?? 50), count: all.length, cursor: null });
      },
    });

    const remove = defineTool({
      ...COMMON,
      name: CO.CompanyDelete.name,
      title: 'Delete a Company (proof fake)',
      description: 'Moves a Company to an in-memory trash.',
      input: CO.CompanyDelete.input,
      output: CO.CompanyDelete.output,
      scope: 'sub-account',
      tables: ['companies'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no undo.' },
      permission: { module: 'companies', action: 'delete' },
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = bucket(context.tenant.subAccountId).get(input.id);
        if (!found || !isRecordVisible(context.visibility, assignment(found))) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        if (found.deletedAt !== null) throw invalid('id', 'The Company is already in the trash.');
        const before = JSON.parse(JSON.stringify(found)) as never;
        found.deletedAt = new Date().toISOString();
        found.version++;
        context.activity.change({ recordKind: 'company', recordId: found.id, before, after: JSON.parse(JSON.stringify(found)) as never, versionBefore: found.version - 1, versionAfter: found.version });
        return Promise.resolve(found);
      },
    });

    return [create, get, list, remove] as Tool[];
  };
}
