// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { isRecordVisible } from '../../packages/platform/tools/src/visibility.ts';
import { C } from '../_support/steps.ts';
import * as M from '../contracts/reporting.ts';
import type { Filter, Out } from '../contracts/shared.ts';
import { z } from '../contracts/shared.ts';

type Contact = Out<typeof C.ContactGet>;
type Stored = { contact: Contact; tags: string[]; source: string | null };
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;
const COMMON = { caps: {}, spends: false, principals: PRINCIPALS, sensitive: false, consent: false, exposure: 'all', copy: NOT_COPIED } as const;
const READ = { ...COMMON, scope: 'sub-account', tables: [], actionClass: 'read', undo: { none: 'Reads change nothing.' } } as const;
const ALLOWED = ['source', 'latestSource', 'ownerId', 'tags'];
const STANDARD = ['firstName', 'lastName', 'email', 'phone', 'city', 'type', 'createdAt'];

function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

function matches(item: Stored, filter: Filter | undefined): boolean {
  if (filter === undefined) return true;
  if ('all' in filter) return filter.all.every((f) => matches(item, f));
  if ('any' in filter) return filter.any.some((f) => matches(item, f));
  if (filter.field === 'tags') return item.tags.includes(String(filter.value));
  if (filter.field === 'source') return item.source === filter.value;
  return true;
}

function valueOf(item: Stored, field: string): string | null {
  if (field === 'source' || field === 'latestSource') return item.source;
  if (field === 'ownerId') return item.contact.ownerId;
  const value = item.contact.fields[field];
  return value === undefined || value === null ? null : String(value);
}

function bounds(period: z.infer<typeof M.Period>): { from: Date; to: Date } {
  if ('from' in period) return { from: new Date(period.from), to: new Date(period.to) };
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return { from: today, to: new Date(today.getTime() + 86_400_000) };
}

export function fakeReporting(flaw: 'none' | 'ignores-visibility' = 'none'): ToolFactory {
  return () => {
    const bySubAccount = new Map<string, Stored[]>();
    const bucket = (subAccountId: string | null) => {
      const key = subAccountId ?? '';
      let found = bySubAccount.get(key);
      if (!found) bySubAccount.set(key, (found = []));
      return found;
    };

    const create = defineTool({
      ...COMMON,
      name: C.ContactCreate.name,
      title: 'Add a Contact (proof fake)',
      description: 'Adds a Contact in memory, with its source and tags.',
      input: C.ContactCreate.input.extend({ source: z.string().optional() }),
      output: C.ContactCreate.output,
      scope: 'sub-account',
      tables: ['contacts'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no trash.' },
      permission: { module: 'contacts', action: 'create' },
      examples: [{ firstName: 'Ada', email: 'ada@example.com' }],
      handler: (input, context) => {
        const email = input.email?.toLowerCase() ?? null;
        const contact: Contact = {
          id: uuidv7(),
          version: 1,
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
          email,
          phone: input.phone ?? null,
          emails: email ? [{ value: email, label: null, primary: true }] : [],
          phones: [],
          type: input.type ?? 'lead',
          city: input.city ?? null,
          companyName: null,
          dateOfBirth: null,
          address: null,
          timeZone: null,
          source: input.source ?? null,
          photoFileId: null,
          ownerId: input.ownerId ?? null,
          followerIds: [],
          tags: [],
          fields: input.fields ?? {},
          createdAt: new Date().toISOString(),
          deletedAt: null,
        };
        bucket(context.tenant.subAccountId).push({ contact, tags: input.tags ?? [], source: input.source ?? null });
        context.activity.change({ recordKind: 'contact', recordId: contact.id, before: null, after: JSON.parse(JSON.stringify(contact)) as never, versionBefore: null, versionAfter: 1 });
        return Promise.resolve(contact);
      },
    });

    const query = defineTool({
      ...READ,
      name: M.MetricQuery.name,
      title: 'Read a Metric (proof fake)',
      description: 'Counts new Contacts in memory.',
      input: M.MetricQuery.input,
      output: M.MetricQuery.output,
      permission: { module: 'reporting', action: 'view' },
      examples: [{ metric: 'contacts.new', period: { preset: 'today' } }],
      handler: (input, context) => {
        if (input.metric !== M.METRICS.newContacts) throw invalid('metric', `No Metric ${input.metric}.`);
        if ((input.clientIds ?? []).some((id) => id !== context.tenant.subAccountId)) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        const breakdowns = input.breakdowns ?? [];
        for (const field of breakdowns) {
          const hidden = context.visibility.hiddenFields.includes(field);
          if (hidden || STANDARD.includes(field)) throw invalid('breakdowns', `Unknown breakdown ${field}. Allowed: ${ALLOWED.join(', ')} (source, owner, tag) and custom fields.`);
        }
        const { from, to } = bounds(input.period);
        const counted = bucket(context.tenant.subAccountId).filter((item) => {
          const at = Date.parse(item.contact.createdAt);
          const visible = flaw === 'ignores-visibility' || isRecordVisible(context.visibility, { ownerIds: item.contact.ownerId ? [item.contact.ownerId] : [], followerIds: [] });
          return visible && at >= from.getTime() && at < to.getTime() && matches(item, input.filter);
        });
        const rows = new Map<string, { key: Record<string, string | null>; value: number }>();
        if (breakdowns.length) {
          for (const item of counted) {
            const key = Object.fromEntries(breakdowns.map((field) => [field, valueOf(item, field)]));
            const id = JSON.stringify(key);
            const row = rows.get(id) ?? { key, value: 0 };
            row.value++;
            rows.set(id, row);
          }
        }
        const figure = (value: number) => ({ value, currency: null, byCurrency: [] });
        return Promise.resolve({
          metric: input.metric,
          period: { from: from.toISOString(), to: to.toISOString() },
          timeZone: input.timeZone ?? 'Etc/UTC',
          unit: 'count' as const,
          exact: true,
          total: figure(counted.length),
          previous: null,
          rows: [...rows.values()].map((r) => ({ ...figure(r.value), key: r.key })),
          series: [],
          gaps: [],
        });
      },
    });

    const list = defineTool({
      ...READ,
      name: M.MetricList.name,
      title: 'List Metrics (proof fake)',
      description: 'Lists the one Metric the fake knows.',
      input: M.MetricList.input,
      output: M.MetricList.output,
      permission: { module: 'reporting', action: 'view' },
      examples: [{}],
      handler: () =>
        Promise.resolve({
          metrics: [
            { key: M.METRICS.newContacts, name: 'New Contacts', module: 'contacts', unit: 'count' as const, exact: true, breakdowns: ALLOWED, filters: ALLOWED, dateBy: ['createdAt'], riseIsGood: true, custom: null },
          ],
        }),
    });

    return [create, query, list] as Tool[];
  };
}
