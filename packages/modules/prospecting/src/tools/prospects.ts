// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, notFound, placeOf, recordTool, rows, unseenIds, visibleRecord } from '@mados/record-core';
import { estimateAt, recordUsage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { ProspectData, ProspectHit } from '../provider.ts';
import { KIND, MODULE, addProspect, prospectNamed, prospectWithRef, readProspects, type Typed } from '../store.ts';
import { importProspects } from './import.ts';
import { linkedContact } from './crm.ts';

export const SEARCH_ITEM = 'prospects.search';
const DAY = 86_400_000;

const Text = (max: number) => z.string().trim().min(1).max(max);

export const Prospect = z.object({
  id: Id,
  name: z.string(),
  category: z.string().nullable(),
  address: z.string().nullable(),
  city: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().int().nullable(),
  source: z.object({ kind: z.enum(['manual', 'provider']), provider: z.string().nullable(), ref: z.string().nullable() }),
  ownerId: Id.nullable(),
  tags: z.array(z.string()),
  version: z.number().int(),
  createdAt: z.string(),
});

const Draft = z.object({ id: Id, prospectId: Id, channel: z.enum(['email', 'sms']), subject: z.string().nullable(), body: z.string(), createdAt: z.string() });

const Hit = z.object({
  ref: z.string(),
  name: z.string(),
  category: z.string().nullable(),
  address: z.string().nullable(),
  city: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().int(),
  prospectId: Id.nullable(),
});

export async function visibleProspect(context: ToolContext, id: string, lock = false) {
  const place = placeOf(context.tenant);
  const record = await visibleRecord(context, place, id, { lock });
  if (record.kind !== KIND) throw notFound();
  const [out] = await readProspects(dbOf(context), place, [id]);
  if (!out) throw notFound();
  return out;
}

async function draftsOf(context: ToolContext, prospectId: string): Promise<z.input<typeof Draft>[]> {
  const place = placeOf(context.tenant);
  const found = await rows<{ id: string; prospect_id: string; channel: 'email' | 'sms'; subject: string | null; body: string; created_at: Date }>(
    dbOf(context),
    'SELECT id, prospect_id, channel, subject, body, created_at FROM prospect_drafts WHERE sub_account_id = $1 AND account_id = $2 AND prospect_id = $3 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 100',
    [place.subAccountId, place.accountId, prospectId],
  );
  return found.map((d) => ({ id: d.id, prospectId: d.prospect_id, channel: d.channel, subject: d.subject, body: d.body, createdAt: d.created_at.toISOString() }));
}

async function already(context: ToolContext, existing: { id: string; name: string }, field: 'ref' | 'name'): Promise<never> {
  const place = placeOf(context.tenant);
  const seen = !(await unseenIds(context, place, [existing.id])).has(existing.id);
  throw invalid(field, seen ? `${existing.name} is a prospect already (${existing.id}).` : 'This business is a prospect already.');
}

const clean = (value: string | null | undefined) => (value === null || value === undefined || value.trim() === '' ? null : value.trim());

export function prospectTools(provider: ProspectData | null): AnyTool[] {
  const providerOrFail = () => {
    if (provider === null) throw invalid('category', 'The data provider is unavailable: none is connected to this server.');
    return provider;
  };

  const search = recordTool({
    name: 'prospects.search',
    title: 'Search for prospects',
    description:
      "Searches the business data provider for businesses of a category in a city (bakeries in Lyon), with their public details, rating and reviews, and whether each is a prospect here already. One search is charged to the Wallet; a search the provider cannot answer costs nothing. Add a result with prospects.create { ref } within a day.",
    input: z.object({ category: Text(200), city: Text(200), limit: z.number().int().min(1).max(50).optional() }),
    output: z.object({ provider: z.string(), results: z.array(Hit) }),
    tables: ['prospect_search_results'],
    actionClass: 'irreversible',
    undo: { none: 'A search was made and charged; its results expire on their own.' },
    permission: { module: MODULE, action: 'create' },
    spends: {
      estimate: (_input, price) => estimateAt(price, [[SEARCH_ITEM, 1]], { amountMicros: 0, currency: 'USD', description: 'One business data search' }),
      reserve: () => ({ item: SEARCH_ITEM, units: 1 }),
    },
    examples: [{ category: 'bakery', city: 'Lyon' }],
    handler: async (input, context) => {
      const data = providerOrFail();
      const limit = input.limit ?? 20;
      const answer = await context.outside(() => data.search({ category: input.category, city: input.city, limit }), { again: 'reads' });
      if (!answer.ok) throw invalid('category', `The data provider is unavailable: ${answer.reason}`);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const results: ProspectHit[] = answer.results.slice(0, limit);
      await db.query('DELETE FROM prospect_search_results WHERE sub_account_id = $1 AND account_id = $2 AND expires_at <= $3', [place.subAccountId, place.accountId, new Date(now)]);
      for (const hit of results) {
        await db.query(
          `INSERT INTO prospect_search_results (sub_account_id, account_id, provider, ref, details, found_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (sub_account_id, account_id, provider, ref) DO UPDATE SET details = EXCLUDED.details, found_at = EXCLUDED.found_at, expires_at = EXCLUDED.expires_at`,
          [place.subAccountId, place.accountId, data.name, hit.ref, JSON.stringify(hit), new Date(now), new Date(now + DAY)],
        );
      }
      const already = new Map(
        (
          await rows<{ id: string; source_ref: string }>(
            db,
            `SELECT p.id, p.source_ref FROM prospects p JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
              WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.source_provider = $3 AND p.source_ref = ANY ($4::text[]) AND r.deleted_at IS NULL`,
            [place.subAccountId, place.accountId, data.name, results.map((r) => r.ref)],
          )
        ).map((r) => [r.source_ref, r.id]),
      );
      recordUsage(context.activity, {
        key: `prospecting:search:${uuidv7()}`,
        item: SEARCH_ITEM,
        quantity: 1,
        ...(context.reservation?.status === 'reserved' ? { reservationId: context.reservation.id } : {}),
      });
      return { provider: data.name, results: results.map((hit) => ({ ...hit, prospectId: already.get(hit.ref) ?? null })) };
    },
  });

  const create = recordTool({
    name: 'prospects.create',
    title: 'Add a prospect',
    description:
      'Adds a prospect: a search result by its ref (with its public details and the provider as source), or a business by hand (name, with category, address, city, phone, email and website). A business already a prospect here (the same result, or the same name in the same city) is refused, naming it. Prospects are Records: owners, tags, notes, Tasks and workflows work on them through the Records tools.',
    input: z.object({
      ref: z.string().min(1).max(300).optional(),
      name: Text(300).optional(),
      category: z.string().max(200).optional(),
      address: z.string().max(500).optional(),
      city: z.string().max(200).optional(),
      phone: z.string().max(40).optional(),
      email: z.string().trim().email().max(320).optional(),
      website: z.string().max(2048).optional(),
      ownerId: Id.optional(),
    }),
    output: Prospect,
    tables: ['records', 'prospects', 'record_state'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Northwind Bakery', city: 'Lyon', website: 'https://northwind.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let typed: Typed;
      if (input.ref !== undefined) {
        const name = provider?.name ?? null;
        const found = name === null ? [] : await rows<{ details: ProspectHit }>(
          db,
          'SELECT details FROM prospect_search_results WHERE sub_account_id = $1 AND account_id = $2 AND provider = $3 AND ref = $4 AND expires_at > $5',
          [place.subAccountId, place.accountId, name, input.ref, new Date(context.now())],
        );
        const hit = found[0]?.details;
        if (name === null || hit === undefined) throw invalid('ref', 'That search result is unknown or more than a day old: search again, then add it.');
        const existing = await prospectWithRef(db, place, name, input.ref);
        if (existing) return already(context, existing, 'ref');
        typed = {
          name: hit.name,
          category: hit.category,
          address: hit.address,
          city: hit.city,
          phone: hit.phone,
          email: hit.email,
          website: hit.website,
          rating: hit.rating,
          reviewCount: hit.reviewCount,
          source: { kind: 'provider', provider: name, ref: input.ref },
        };
      } else {
        if (input.name === undefined) throw invalid('name', 'Name the business, or add a search result by its ref.');
        const existing = await prospectNamed(db, place, input.name, clean(input.city));
        if (existing) return already(context, existing, 'name');
        typed = {
          name: input.name,
          category: clean(input.category),
          address: clean(input.address),
          city: clean(input.city),
          phone: clean(input.phone),
          email: clean(input.email),
          website: clean(input.website),
          rating: null,
          reviewCount: null,
          source: { kind: 'manual', provider: null, ref: null },
        };
      }
      const id = await addProspect(context, db, place, typed, input.ownerId);
      const [out] = await readProspects(db, place, [id]);
      if (!out) throw new Error(`prospect ${id} vanished as it was made`);
      return out;
    },
  });

  const get = recordTool({
    name: 'prospects.get',
    title: 'Read a prospect',
    description: "A prospect: its business details, source, owner and tags, the outreach drafted for it, and the Contact it was added to the CRM as (prospects.add-to-crm), when the caller may see it. One in the trash, or one the caller may not see, is not found.",
    input: z.object({ id: Id }),
    output: Prospect.extend({ drafts: z.array(Draft), contactId: Id.nullable().describe('The Contact it was added to the CRM as, or null: not added, or a Contact the caller may not see.') }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const prospect = await visibleProspect(context, input.id);
      const contactId = await linkedContact(dbOf(context), placeOf(context.tenant), input.id);
      const seen = contactId !== null && !(await unseenIds(context, placeOf(context.tenant), [contactId])).has(contactId);
      return { ...prospect, drafts: await draftsOf(context, input.id), contactId: seen ? contactId : null };
    },
  });

  const list = recordTool({
    name: 'prospects.list',
    title: 'List prospects',
    description: 'Prospects the caller may see, newest first: all of them, or those of a category or city.',
    input: z.object({ category: z.string().max(200).optional(), city: z.string().max(200).optional(), limit: z.number().int().min(1).max(500).optional() }),
    output: z.object({ prospects: z.array(Prospect), providerSearchAvailable: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { city: 'Lyon' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<{ id: string }>(
        db,
        `SELECT p.id FROM prospects p JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND r.deleted_at IS NULL AND ($3::text IS NULL OR p.category_folded = lower($3)) AND ($4::text IS NULL OR p.city_folded = lower($4))
          ORDER BY r.created_at DESC, p.id DESC LIMIT $5`,
        [place.subAccountId, place.accountId, clean(input.category), clean(input.city), input.limit ?? 200],
      );
      const hidden = await unseenIds(context, place, found.map((r) => r.id));
      return { prospects: await readProspects(db, place, found.map((r) => r.id).filter((id) => !hidden.has(id))), providerSearchAvailable: provider !== null && provider.available !== false };
    },
  });

  const saveDraft = recordTool({
    name: 'prospects.drafts.save',
    title: 'Save an outreach draft for a prospect',
    description: 'Saves outreach for a prospect (an email with its subject, or a text) as a draft on the prospect, as an assistant or a person wrote it. Nothing is sent: a person sends it. Undo removes the draft.',
    input: z.object({ prospectId: Id, channel: z.enum(['email', 'sms']), subject: z.string().trim().max(300).optional(), body: Text(20_000) }),
    output: Draft,
    tables: ['prospect_drafts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ prospectId: EXAMPLE_ID, channel: 'email', subject: 'Your website', body: 'Hello, we noticed your bakery has no online ordering yet.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await visibleProspect(context, input.prospectId);
      const id = uuidv7();
      const now = new Date(context.now());
      const subject = input.channel === 'email' ? (clean(input.subject) ?? null) : null;
      const { principal } = context.tenant;
      await db.query(
        'INSERT INTO prospect_drafts (sub_account_id, account_id, id, prospect_id, channel, subject, body, created_by_kind, created_by_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [place.subAccountId, place.accountId, id, input.prospectId, input.channel, subject, input.body, principal.kind, principal.id, now],
      );
      const value = { prospectId: input.prospectId, channel: input.channel, subject, body: input.body, deletedAt: null };
      context.activity.change({ recordKind: DRAFT_KIND, recordId: id, before: null, after: value, versionBefore: null, versionAfter: 1 });
      return { id, prospectId: input.prospectId, channel: input.channel, subject, body: input.body, createdAt: now.toISOString() };
    },
  });

  return [search, create, importProspects, get, list, saveDraft];
}

export const DRAFT_KIND = 'prospect-draft';
