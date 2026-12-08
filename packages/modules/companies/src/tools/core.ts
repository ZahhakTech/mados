// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, applyValues, checkRequired, dbOf, invalid, phoneCountry, placeOf, recordLines, recordTool, rows, saveStates, stateOf, kept } from '@mados/record-core';
import { actingUserOf, INTERNAL_AGENTS, NeedsPerson, notByAPerson, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callOrFail } from '../call.ts';
import { NAME_MAX, addCompany, fieldsFor, newTyped, refuseDomainClash, replayedCompany, saveCompany, visibleCompany } from '../company.ts';
import { Company, Values } from '../schemas.ts';
import { KIND, describeTyped, readCompany, refuseHidden, typedOf, withoutHidden } from '../store.ts';
import { checkedAddress, checkedDomain, checkedEmail, checkedPhone, text } from '../values.ts';
import { databaseNow } from '@mados/db';

const COMPANIES = 'companies';
const AGENT_DELETE_LIMIT = 100;

export function coreTools(): AnyTool[] {
  const create = recordTool({
    name: 'companies.create',
    title: 'Add a Company',
    description:
      'Adds a Company with a name and, optionally, a website domain, phone, email, city, address, owner, tags and custom fields. The domain is stored lower-cased without the scheme or a leading "www."; no two Companies of a Sub-account share one.',
    input: z.object({ name: z.string().trim().min(1).max(NAME_MAX), ...Values, ownerId: Id.optional(), tags: z.array(z.string()).optional() }),
    output: Company,
    answerReplay: (saved, context) => replayedCompany(context, saved),
    tables: ['records', 'companies', 'record_state', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: COMPANIES, action: 'create' },
    examples: [{ name: 'Northwind', city: 'Paris' }, { name: 'Fabrikam', phone: '+12025550110', city: 'Lyon', tags: ['partner'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      refuseHidden(input, (await fieldsFor(context, db, place)).hidden);
      const typed = newTyped(input, '', await phoneCountry(db, place));
      await refuseDomainClash(context, place, typed.domain);
      const id = await addCompany(context, db, place, typed, { ownerId: input.ownerId ?? null, tags: input.tags, fields: input.fields });
      return readCompany(db, place, id, context.visibility);
    },
  });

  const get = recordTool({
    name: 'companies.get',
    title: 'Read a Company',
    description:
      "A Company's fields, owner, followers, tags, custom field values and how many Contacts are linked to it. Fields the caller's Role hides are left out. A Company in the trash, or one the caller may not see, is not found.",
    input: z.object({ id: Id }),
    output: Company,
    tables: [],
    actionClass: 'read',
    permission: { module: COMPANIES, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await visibleCompany(context, place, input.id);
      return readCompany(db, place, input.id, context.visibility);
    },
  });

  const update = recordTool({
    name: 'companies.update',
    title: 'Edit a Company',
    description:
      "Changes a Company's name, domain, phone, email, city, address and custom field values; null clears one. Give the version you saw to refuse the save when someone saved a newer one. The domain stays unique in the Sub-account.",
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the save.'),
      name: z.string().trim().min(1).max(NAME_MAX).optional(),
      ...Values,
      domain: z.string().max(2048).nullable().optional(),
      phone: z.string().max(40).nullable().optional(),
      email: z.string().max(320).nullable().optional(),
      city: z.string().max(200).nullable().optional(),
    }),
    output: Company,
    answerReplay: (saved, context) => replayedCompany(context, saved),
    tables: ['records', 'companies', 'record_state', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: COMPANIES, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, city: 'Paris' }, { id: EXAMPLE_ID, phone: '+12025550111' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleCompany(context, place, input.id, { lock: true });
      const { record, row } = current;
      const { hidden } = await fieldsFor(context, db, place);
      refuseHidden(input, hidden);
      if (input.version !== undefined && input.version !== record.version) {
        throw invalid(
          'version',
          `${withoutHidden(row, hidden).name ?? 'The Company'} was changed since version ${input.version}: it is now version ${record.version}, with ${describeTyped(row, hidden)}. Read it again and save your change on top.`,
        );
      }
      const next = typedOf(row);
      if (input.name !== undefined) next.name = input.name;
      if (input.domain !== undefined) {
        const domain = text(input.domain);
        next.domain = domain === null ? null : checkedDomain(domain);
      }
      if (input.phone !== undefined) {
        const phone = text(input.phone);
        next.phone = phone === null ? null : checkedPhone(phone, 'phone', await phoneCountry(db, place));
      }
      if (input.email !== undefined) {
        const email = text(input.email);
        next.email = email === null ? null : checkedEmail(email);
      }
      if (input.city !== undefined) next.city = text(input.city);
      if (input.address !== undefined) next.address = checkedAddress(input.address, row.address);
      if (next.domain !== row.domain) await refuseDomainClash(context, place, next.domain, [record.id]);
      const { defs } = await fieldsFor(context, db, place);
      const shared = stateOf(record);
      if (input.fields !== undefined) {
        shared.fields = applyValues(defs, record.fields, input.fields, hidden);
        checkRequired(defs, shared.fields, 'fields', record.fields);
      }
      const version = await saveCompany(context, db, place, current, next, shared, defs);
      if (version === null) return kept(context, await readCompany(db, place, record.id, context.visibility));
      context.activity.event({ type: 'companies.updated', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { companyId: record.id } });
      return readCompany(db, place, record.id, context.visibility);
    },
  });

  const remove = recordTool({
    name: 'companies.delete',
    title: 'Delete a Company',
    description:
      'Moves a Company, with its notes, files and links, to the trash, where it can be restored for 30 days. Opportunities opened for it go to the trash with it. Linked Contacts stay.',
    input: z.object({ id: Id }),
    output: Company,
    answerReplay: (saved, context) => replayedCompany(context, saved),
    tables: ['records', 'companies'],
    actionClass: 'reversible',
    permission: { module: COMPANIES, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record } = await visibleCompany(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt !== null) return kept(context, await readCompany(db, place, record.id, context.visibility));
      const sponsor = actingUserOf(context.tenant.principal);
      if (notByAPerson(context) && sponsor !== null && context.approved !== true) {
        const [counted] = await rows<{ n: string }>(
          db,
          `SELECT count(*) AS n FROM activity_log
           WHERE account_id = $1 AND action = 'companies.delete' AND on_behalf_of = $2 AND principal_kind = ANY ($3::text[])
             AND at > now() - interval '30 days' AND undo_of IS NULL`,
          [place.accountId, sponsor, [...INTERNAL_AGENTS]],
        );
        const done = Number(counted?.n ?? 0);
        if (done >= AGENT_DELETE_LIMIT) {
          throw new NeedsPerson('bulk-delete', `Agents acting for this User deleted ${done} Companies in the last 30 days, more than ${AGENT_DELETE_LIMIT}, so a person must approve each further delete.`);
        }
      }
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: (await databaseNow(db)).toISOString() } }], () => Promise.resolve([]));
      recordLines(context, lines);
      const opened = await callOrFail<{ opportunities: { id: string }[] }>(context, 'opportunities.list', { filter: { field: 'companyId', op: 'is', value: record.id }, limit: 500 }, [
        'unknown_tool',
      ]);
      const trashed: string[] = [];
      for (const opportunity of opened?.opportunities ?? []) {
        await callOrFail(context, 'opportunities.delete', { id: opportunity.id }, [], opportunity.id);
        trashed.push(opportunity.id);
      }
      await setTrashedWith(db, place, record.id, trashed);
      context.activity.event({ type: 'companies.deleted', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { companyId: record.id, opportunityIds: trashed } });
      return readCompany(db, place, record.id, context.visibility);
    },
  });

  const restore = recordTool({
    name: 'companies.restore',
    title: 'Restore a Company',
    description:
      'Brings a Company back from the trash with its fields, tags, notes, files, links and the Opportunities that went to the trash with it. Refused while a live Company holds its domain.',
    input: z.object({ id: Id }),
    output: Company,
    answerReplay: (saved, context) => replayedCompany(context, saved),
    tables: ['records', 'companies'],
    actionClass: 'reversible',
    permission: { module: COMPANIES, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleCompany(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt === null) return kept(context, await readCompany(db, place, record.id, context.visibility));
      await refuseDomainClash(context, place, row.domain, [record.id], 'id');
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: null } }], () => Promise.resolve([]));
      recordLines(context, lines);
      for (const id of row.trashedWith) await callOrFail(context, 'opportunities.restore', { id }, ['not_found', 'invalid_input', 'unknown_tool'], id);
      await setTrashedWith(db, place, record.id, []);
      context.activity.event({ type: 'companies.restored', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { companyId: record.id } });
      return readCompany(db, place, record.id, context.visibility);
    },
  });

  return [create, get, update, remove, restore];
}

async function setTrashedWith(db: ClientBase, place: { subAccountId: string; accountId: string }, id: string, ids: readonly string[]): Promise<void> {
  await db.query('UPDATE companies SET trashed_with = $4::uuid[] WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, [...ids]]);
}
