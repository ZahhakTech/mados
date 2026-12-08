// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { uuidv7 } from '../../packages/platform/tools/src/ids.ts';
import { C } from '../_support/steps.ts';
import type { Condition, Filter, Out } from '../contracts/shared.ts';

type Contact = Out<typeof C.ContactGet>;
type Tool = ReturnType<ToolFactory>[number];

const PRINCIPALS = ['user', 'connected-assistant'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;

function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

function matches(contact: Contact, filter: Filter | undefined): boolean {
  if (filter === undefined) return true;
  if ('all' in filter) return filter.all.every((f) => matches(contact, f));
  if ('any' in filter) return filter.any.some((f) => matches(contact, f));
  const condition: Condition = filter;
  const value = (contact as unknown as Record<string, unknown>)[condition.field];
  return condition.op === 'is' ? value === condition.value : true;
}

export function fakeContacts(flaw: 'none' | 'keeps-case' = 'none'): ToolFactory {
  return () => {
    const bySubAccount = new Map<string, Map<string, Contact>>();
    let order = 0;
    const created = new Map<string, number>();
    const bucket = (subAccountId: string | null) => {
      const key = subAccountId ?? '';
      let found = bySubAccount.get(key);
      if (!found) bySubAccount.set(key, (found = new Map()));
      return found;
    };

    const create = defineTool({
      name: C.ContactCreate.name,
      title: 'Add a Contact (proof fake)',
      description: 'Adds a Contact in memory.',
      input: C.ContactCreate.input,
      output: C.ContactCreate.output,
      scope: 'sub-account',
      tables: ['contacts'],
      actionClass: 'compensatable',
      undo: { none: 'A proof fake keeps no trash.' },
      caps: {},
      spends: false,
      permission: { module: 'contacts', action: 'create' },
      principals: PRINCIPALS,
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
      examples: [{ firstName: 'Ada', email: 'ada@example.com' }],
      handler: (input, context) => {
        if (input.email === undefined && input.phone === undefined) {
          throw new ToolError({
            code: 'invalid_input',
            message: 'Give an email or a phone.',
            fields: [{ path: 'email', message: 'Give an email or a phone.' }, { path: 'phone', message: 'Give an email or a phone.' }],
          });
        }
        let email: string | null = null;
        if (input.email !== undefined) {
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email)) throw invalid('email', 'The email is not valid.');
          email = flaw === 'keeps-case' ? input.email : input.email.toLowerCase();
        }
        let phone: string | null = null;
        if (input.phone !== undefined) {
          const digits = input.phone.replace(/\D/g, '');
          if (input.phone.trim().startsWith('+') && digits.length >= 8) phone = `+${digits}`;
          else if (digits.length === 10) phone = `+1${digits}`;
          else throw invalid('phone', 'The number is not valid.');
        }
        const contact: Contact = {
          id: uuidv7(),
          version: 1,
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
          email,
          phone,
          emails: email ? [{ value: email, label: null, primary: true }] : [],
          phones: phone ? [{ value: phone, label: null, primary: true }] : [],
          type: input.type ?? 'lead',
          city: input.city ?? null,
          companyName: input.companyName ?? null,
          dateOfBirth: input.dateOfBirth ?? null,
          address: input.address ?? null,
          timeZone: input.timeZone ?? null,
          source: input.source ?? 'manual',
          photoFileId: null,
          ownerId: input.ownerId ?? null,
          followerIds: [],
          tags: [],
          fields: input.fields ?? {},
          createdAt: new Date().toISOString(),
          deletedAt: null,
        };
        bucket(context.tenant.subAccountId).set(contact.id, contact);
        created.set(contact.id, ++order);
        context.activity.change({ recordKind: 'contact', recordId: contact.id, before: null, after: JSON.parse(JSON.stringify(contact)) as never, versionBefore: null, versionAfter: 1 });
        return Promise.resolve(contact);
      },
    });

    const get = defineTool({
      name: C.ContactGet.name,
      title: 'Get a Contact (proof fake)',
      description: 'Reads a Contact from memory.',
      input: C.ContactGet.input,
      output: C.ContactGet.output,
      scope: 'sub-account',
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      caps: {},
      spends: false,
      permission: { module: 'contacts', action: 'view' },
      principals: PRINCIPALS,
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: (input, context) => {
        const found = bucket(context.tenant.subAccountId).get(input.id);
        if (!found) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        return Promise.resolve(found);
      },
    });

    const list = defineTool({
      name: C.ContactList.name,
      title: 'List Contacts (proof fake)',
      description: 'Lists Contacts from memory.',
      input: C.ContactList.input,
      output: C.ContactList.output,
      scope: 'sub-account',
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      caps: {},
      spends: false,
      permission: { module: 'contacts', action: 'view' },
      principals: PRINCIPALS,
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
      examples: [{}],
      handler: (input, context) => {
        const all = [...bucket(context.tenant.subAccountId).values()].filter((c) => matches(c, input.filter));
        const newest = input.sort?.[0]?.field === 'createdAt' && input.sort[0].direction === 'desc';
        all.sort((a, b) => ((created.get(a.id) ?? 0) - (created.get(b.id) ?? 0)) * (newest ? -1 : 1));
        return Promise.resolve({ contacts: all.slice(0, input.limit ?? 50), count: all.length, cursor: null, broken: [] });
      },
    });

    return [create, get, list] as Tool[];
  };
}
