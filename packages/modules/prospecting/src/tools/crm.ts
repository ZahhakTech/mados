// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, findRecords, invalid, notFound, placeOf, recordTool, rows, standardLinkLabel, MOVED_SINCE, takeAgain, takeRecords, unseenIds, type Place } from '@mados/record-core';
import { kept, namesId, ToolError, type AnyTool, type CallResult, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { KIND, MODULE, readProspects, type ProspectOut } from '../store.ts';

export const ADD_TO_CRM_MAX = 100;

const CONTACT_LABEL = { name: 'Prospect', otherName: 'Contact', fromKind: KIND, toKind: 'contact' } as const;

const SOURCE = 'Prospecting';

const OPPORTUNITIES = 'opportunities';

const Outcome = z.object({
  prospectId: z.uuid(),
  outcome: z.enum(['created', 'matched', 'already', 'skipped']).describe('created: a new Contact was made; matched: an existing Contact holding its email or phone; already: it was linked to a Contact before; skipped: see reason.'),
  contactId: z.uuid().nullable(),
  opportunityId: z.uuid().nullable(),
  reason: z.string().nullable(),
});

type Result = z.infer<typeof Outcome>;

const text = (value: string | null, max: number): string | undefined => {
  const t = value?.trim() ?? '';
  return t === '' ? undefined : t.slice(0, max);
};

export async function linkedContact(db: ClientBase, place: Place, prospectId: string): Promise<string | null> {
  const found = await rows<{ other: string }>(
    db,
    `SELECT CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AS other FROM record_links l
       JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END
      WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND (l.from_id = $3 OR l.to_id = $3) AND o.kind = 'contact' AND o.deleted_at IS NULL
      ORDER BY l.created_at, l.id LIMIT 1`,
    [place.subAccountId, place.accountId, prospectId],
  );
  return found[0]?.other ?? null;
}

const reasonOf = (result: CallResult & { ok: false }) => result.error.message;

export function crmTools(): AnyTool[] {
  const addToCrm = recordTool({
    name: 'prospects.add-to-crm',
    title: 'Add prospects to the CRM',
    description:
      "Adds one or more prospects to the CRM: each makes or matches its Contact by the business's email or phone, as contacts.upsert does (a new Contact takes the business's name as its company, its city and \"Prospecting\" as its source; one matched takes the company and city only where it has none, and keeps its own source), is linked to that Contact, and, with opportunity, gets an open Opportunity in that pipeline named after the business (its first stage unless stageId is given; a Contact's open one there is kept and moved to that stage). A prospect linked to a Contact already is left as it is (already), and one with neither email nor phone is skipped, saying so. The caller needs their own rights to add Contacts and, with opportunity, Opportunities (refused as forbidden before anything is read or written). Each prospect added starts the workflow trigger \"Added from prospecting\" on its Contact.",
    input: z.object({
      prospectIds: z.array(namesId({ record: true })).min(1).max(ADD_TO_CRM_MAX).describe('Prospects to add (ids from prospects_list).'),
      opportunity: z
        .object({
          pipelineId: namesId({ read: 'pipelines.get' }).describe('The pipeline each prospect gets an open Opportunity in (ids from pipelines_list).'),
          stageId: z.uuid().optional().describe("A stage of that pipeline; the pipeline's first when none is given."),
        })
        .optional(),
    }),
    output: z.object({ results: z.array(Outcome) }),
    tables: ['link_labels'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    needs: [{ module: OPPORTUNITIES, action: 'create', for: 'adding prospects with an Opportunity', when: (input) => input.opportunity !== undefined }],
    calls: ['contacts.upsert', 'records.links.add', 'opportunities.upsert'],
    includes: ['contacts.upsert.holders', 'companies.contacts.holders', 'opportunities.upsert.holders'],
    examples: [{ prospectIds: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'] }, { prospectIds: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'], opportunity: { pipelineId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.prospectIds.map((id) => id.toLowerCase()))].sort();

      const opportunity = input.opportunity;
      if (opportunity !== undefined) {
        const pipeline = await context.tools.call('pipelines.get', { id: opportunity.pipelineId });
        if (!pipeline.ok) {
          if (pipeline.error.code === 'not_found') throw invalid('opportunity.pipelineId', 'There is no such pipeline here.');
          if (pipeline.error.code === 'invalid_input') throw invalid('opportunity.pipelineId', reasonOf(pipeline));
          throw new ToolError(pipeline.error);
        }
        const stages = (pipeline.data as { stages: { id: string }[] }).stages;
        if (opportunity.stageId !== undefined && !stages.some((s) => s.id === opportunity.stageId?.toLowerCase())) throw invalid('opportunity.stageId', 'That stage is not one of the pipeline\'s.');
      }

      const found = await findRecords(db, place, ids);
      const hidden = await unseenIds(context, place, ids);
      for (const id of ids) {
        const record = found.get(id);
        if (!record || record.kind !== KIND || record.deletedAt !== null || hidden.has(id)) throw notFound();
      }
      const prospects = new Map((await readProspects(db, place, ids)).map((p) => [p.id, p]));

      if (ids.length > 1) await takeBatch(context, place, [...prospects.values()], opportunity?.pipelineId);

      const results: Result[] = [];
      let wrote = false;
      for (const id of ids) {
        const prospect = prospects.get(id);
        if (!prospect) throw notFound();
        const { result, upserted } = await addOne(context, place, prospect, opportunity);
        wrote ||= upserted;
        results.push(result);
      }
      return wrote ? { results } : kept(context, { results });
    },
  });
  return [addToCrm];
}

async function takeBatch(context: ToolContext, place: Place, prospects: readonly ProspectOut[], pipelineId: string | undefined): Promise<void> {
  const db = dbOf(context);
  const emails = prospects.flatMap((p) => text(p.email, 320) ?? []);
  const phones = prospects.flatMap((p) => text(p.phone, 40) ?? []);
  if (!emails.length && !phones.length) return;
  const idsOf = async (tool: string, input: Record<string, unknown>) => {
    const answer = await context.tools.call(tool, input);
    if (!answer.ok) {
      if (tool === 'companies.contacts.holders' && answer.error.code === 'unknown_tool') return [];
      throw new ToolError(answer.error);
    }
    return (answer.data as { ids: string[] }).ids;
  };
  const contactIds = () => idsOf('contacts.upsert.holders', { emails, phones });
  const companyIds = (hold: boolean) => idsOf('companies.contacts.holders', { emails, hold });
  const opportunityIds = (contacts: readonly string[], hold: boolean) =>
    pipelineId === undefined ? Promise.resolve([]) : idsOf('opportunities.upsert.holders', { pipelineId, contactIds: contacts, hold });
  await takeAgain(db, 'The businesses or Contacts in this batch changed while they were being added. Add these prospects to the CRM again.', async () => {
    const contacts = await contactIds();
    const opportunities = await opportunityIds(contacts, false);
    const companies = await companyIds(false);
    const taken = new Set([...companies, ...contacts, ...opportunities, ...prospects.map((p) => p.id)]);
    await takeRecords(db, place, [...taken], [...taken]);
    if ((await contactIds()).some((id) => !taken.has(id))) return MOVED_SINCE;
    if ((await companyIds(true)).some((id) => !taken.has(id))) return MOVED_SINCE;
    if ((await opportunityIds(contacts, true)).some((id) => !taken.has(id))) return MOVED_SINCE;
    return null;
  });
}

async function addOne(context: ToolContext, place: Place, prospect: ProspectOut, opportunity: { pipelineId: string; stageId?: string | undefined } | undefined): Promise<{ result: Result; upserted: boolean }> {
  const db = dbOf(context);
  const none = { prospectId: prospect.id, contactId: null, opportunityId: null };
  const shown = async (contactId: string) => ((await unseenIds(context, place, [contactId])).has(contactId) ? null : contactId);

  const linked = await linkedContact(db, place, prospect.id);
  const already = async (contactId: string) => ({ ...none, outcome: 'already' as const, contactId: await shown(contactId), reason: 'This prospect is in the CRM already.' });
  if (linked !== null) return { result: await already(linked), upserted: false };
  const email = text(prospect.email, 320);
  const phone = text(prospect.phone, 40);
  if (email === undefined && phone === undefined) return { result: { ...none, outcome: 'skipped', reason: 'This prospect has no email or phone to find or add its Contact by.' }, upserted: false };

  const companyName = text(prospect.name, 200);
  const city = text(prospect.city, 200);
  const upsert = await context.tools.call(
    'contacts.upsert',
    { ...(email === undefined ? {} : { email }), ...(phone === undefined ? {} : { phone }), ...(companyName === undefined ? {} : { companyName }), ...(city === undefined ? {} : { city }), source: SOURCE, blanksOnly: true },
    { key: `contact:${prospect.id}` },
  );
  if (!upsert.ok) {
    if (upsert.error.code !== 'invalid_input') throw new ToolError(upsert.error);
    return { result: { ...none, outcome: 'skipped', reason: reasonOf(upsert) }, upserted: false };
  }
  const made = upsert.data as { result: 'created' | 'updated'; contact: { id: string } };
  const contactId = made.contact.id;

  await takeRecords(db, place, [contactId, prospect.id], [contactId, prospect.id]);
  const prospectNow = (await findRecords(db, place, [prospect.id])).get(prospect.id);
  if (!prospectNow || prospectNow.deletedAt !== null) return { result: { ...none, contactId, outcome: 'skipped', reason: 'This prospect was moved to the trash meanwhile.' }, upserted: true };
  const other = await linkedContact(db, place, prospect.id);
  if (other !== null) return { result: await already(other), upserted: true };

  const label = await standardLinkLabel(context, db, place, CONTACT_LABEL);
  const ends = label.fromKind === KIND ? { fromId: prospect.id, toId: contactId } : { fromId: contactId, toId: prospect.id };
  const link = await context.tools.call('records.links.add', { ...ends, labelId: label.id }, { key: `link:${prospect.id}` });
  if (!link.ok) throw new ToolError(link.error);

  let opportunityId: string | null = null;
  if (opportunity !== undefined) {
    const upserted = await context.tools.call(
      'opportunities.upsert',
      { contactId, pipelineId: opportunity.pipelineId, ...(opportunity.stageId === undefined ? {} : { stageId: opportunity.stageId }), nameIfNew: prospect.name.slice(0, 300) },
      { key: `opportunity:${prospect.id}` },
    );
    if (!upserted.ok) throw new ToolError(upserted.error);
    opportunityId = (upserted.data as { opportunity: { id: string } }).opportunity.id;
  }

  const contactMade = made.result === 'created';
  context.activity.event({
    type: 'prospects.added-to-crm',
    schemaVersion: 1,
    recordKind: 'contact',
    recordId: contactId,
    data: { contactId, prospectId: prospect.id, made: contactMade, opportunityId, category: prospect.category, city: prospect.city, source: prospect.source.kind },
  });
  return { result: { prospectId: prospect.id, outcome: contactMade ? 'created' : 'matched', contactId, opportunityId, reason: null }, upserted: true };
}
