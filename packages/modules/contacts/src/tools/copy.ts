// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { copyTarget } from '@mados/copying';
import { carryVisitorFields, dbOf, EXAMPLE_ID, hiddenKeys, Id, invalid, loadFields, notFound, recordTool, type FieldDef } from '@mados/record-core';
import { ToolError, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { CONTACT_CREATE_TABLES } from '../contact.ts';
import { Contact } from '../schemas.ts';
import { withoutHidden } from '../store.ts';

function accepts(source: FieldDef, destination: FieldDef, value: unknown): boolean {
  if (source.type !== destination.type || ['file', 'users', 'calculated'].includes(source.type)) return false;
  if (source.type !== 'single-choice' && source.type !== 'multiple-choice') return true;
  const options = new Set(destination.options.map((v) => v.toLowerCase()));
  return (Array.isArray(value) ? value : [value]).every((v) => typeof v === 'string' && options.has(v.toLowerCase()));
}

async function readHere(context: ToolContext, id: string, subAccountId: string) {
  const read = await context.tools.call('contacts.get', { id }, { subAccountId, asOwnAction: true });
  if (!read.ok) throw new ToolError(read.error);
  return Contact.parse(read.data);
}

export const copyContact = recordTool({
  name: 'contacts.copy',
  title: 'Copy a Contact to another Sub-account',
  description: "Use this to make a new Contact in another Sub-account of this Account, from fields and tag names you can read. File and User references, Channel handles, activity and consent history stay with the original. Do Not Disturb is carried over. The destination must have room and accept the new Contact under its duplicate and required-field rules.",
  scope: 'account',
  input: z.object({ id: Id, fromSubAccountId: Id, toSubAccountId: Id }),
  output: z.object({ id: Id }),
  actionClass: 'reversible',
  permission: { module: 'contacts', action: 'create' },
  calls: ['contacts.get', 'contacts.create'],
  tables: CONTACT_CREATE_TABLES,
  examples: [{ id: EXAMPLE_ID, fromSubAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', toSubAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1d' }],
  answerReplay: async (saved, context) => {
    const { rows } = await dbOf(context).query<{ sub_account_id: string }>('SELECT sub_account_id FROM records WHERE account_id = $1 AND id = $2 AND kind = $3', [context.tenant.accountId, saved.id, 'contact']);
    const destination = rows[0];
    if (!destination) throw notFound();
    await readHere(context, saved.id, destination.sub_account_id);
    return saved;
  },
  handler: async ({ id, fromSubAccountId, toSubAccountId }, context) => {
    if (fromSubAccountId.toLowerCase() === toSubAccountId.toLowerCase()) throw invalid('toSubAccountId', 'Choose a different Sub-account for the new Contact.');
    await copyTarget(context, { from: fromSubAccountId, to: toSubAccountId, path: 'toSubAccountId', as: 'contacts.create' });
    const source = await readHere(context, id, fromSubAccountId);
    const db = dbOf(context);
    const accountId = context.tenant.accountId;
    const destinations = await loadFields(db, { accountId, subAccountId: toSubAccountId }, 'contact');
    const hidden = hiddenKeys(destinations, await context.visibilityIn(toSubAccountId));
    if (source.dnd === undefined || (source.dnd.length > 0 && hidden.has('dnd'))) {
      throw new ToolError({ code: 'forbidden', message: 'Your Role must allow the copy to preserve the Contact’s Do Not Disturb settings.' });
    }
    const fields: Record<string, unknown> = {};
    if (Object.keys(source.fields).length > 0) {
      const definitions = await loadFields(db, { accountId, subAccountId: fromSubAccountId }, 'contact');
      const byKey = new Map(destinations.map((field) => [field.key, field]));
      for (const field of definitions) {
        const next = byKey.get(field.key);
        const value = source.fields[field.key];
        if (next && value !== null && value !== undefined && !hidden.has(field.key) && accepts(field, next, value)) fields[field.key] = value;
      }
    }
    const input = withoutHidden({
      firstName: source.firstName ?? undefined, lastName: source.lastName ?? undefined,
      emails: source.emails, phones: source.phones?.map(({ value, label, primary }) => ({ value, label, primary })),
      type: source.type, city: source.city ?? undefined, companyName: source.companyName ?? undefined,
      dateOfBirth: source.dateOfBirth ?? undefined, address: source.address ?? undefined,
      timeZone: source.timeZone ?? undefined, source: source.source ?? undefined,
      dnd: source.dnd.length > 0 ? source.dnd : undefined, tags: source.tags.map((tag) => tag.name), fields,
    }, hidden);
    const made = await context.tools.call('contacts.create', input, { subAccountId: toSubAccountId, asOwnAction: true });
    if (!made.ok) throw new ToolError(made.error);
    const copied = Contact.parse(made.data);
    await carryVisitorFields(db, { accountId, subAccountId: fromSubAccountId }, source, { accountId, subAccountId: toSubAccountId }, copied);
    return { id: copied.id };
  },
});
