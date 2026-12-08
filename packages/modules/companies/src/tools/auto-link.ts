// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  addLinks,
  changed,
  dbOf,
  findRecords,
  invalid,
  linkSnapshot,
  loadLinkLabel,
  notFound,
  placeOf,
  recordTool,
  rows,
  kept,
  seenIds,
  visibleRecord,
  standardLinkLabel,
  lockStandardLinkLabel,
  standardValues,
  takeAgain,
  takeRecords,
  MOVED_SINCE,
  type LinkLabel,
  type Place,
} from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addCompany, domainHolder } from '../company.ts';
import { KIND } from '../store.ts';
import { WEBMAIL, businessDomain, checkedDomain } from '../values.ts';
import { loadSettings } from './settings.ts';

const CONTACT = 'contact';
export const LINK_BATCH = 1000;

const STANDARD_LABEL = { name: 'employee', otherName: 'company', fromKind: CONTACT, toKind: KIND } as const;

async function labelFor(context: ToolContext, db: ClientBase, place: Place, chosen: string | null): Promise<LinkLabel> {
  if (chosen !== null) {
    const label = await loadLinkLabel(db, place, chosen);
    if (label !== null && label.deletedAt === null && [label.fromKind, label.toKind].sort().join() === `${KIND},${CONTACT}`) return label;
  }
  return standardLinkLabel(context, db, place, STANDARD_LABEL);
}

async function liveLinks(db: ClientBase, place: Place, labelId: string, ids: readonly string[]): Promise<{ from: string; to: string }[]> {
  return rows<{ from: string; to: string }>(
    db,
    `SELECT from_id AS "from", to_id AS "to" FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL
       AND (from_id = ANY ($4::uuid[]) OR to_id = ANY ($4::uuid[]))`,
    [place.subAccountId, place.accountId, labelId, [...ids]],
  );
}

export function autoLinkTools(): AnyTool[] {
  const link = recordTool({
    name: 'companies.contacts.link',
    title: 'Link Contacts to the Companies of their email domains',
    description:
      "Links each Contact to the Company whose domain is its primary email's domain (or to the one with the domain given), with the link label of the setting for linking Contacts automatically (or the label marked automatic; a Sub-account with no label between Contacts and Companies gets the standard \"employee\" one), adding a Company named after the domain when none has it. Public webmail domains never match or make a Company. Contacts already linked with that label are left as they are. The Contacts tools call it when they add or import Contacts with the setting on.",
    input: z.object({
      contactIds: z.array(Id).min(1).max(LINK_BATCH),
      domain: z.string().max(2048).optional().describe("Link every one of these Contacts to the Company with this domain, whatever their emails, instead of each to its own email's."),
      companyId: Id.optional().describe("Link every one of these Contacts to this Company (one the caller sees), whatever their emails: how a person links a Contact to a Company by hand."),
      later: z
        .array(Id)
        .optional()
        .describe(
          "Contacts the caller links in its later calls of this tool in the same transaction (an import's later batches): this call takes their Companies and domains with its own, so no later call takes one after this call's, out of the order a merge takes them. This call links none of them.",
        ),
    }),
    output: z.object({ links: z.array(z.object({ contactId: Id, companyId: Id, companyAdded: z.boolean() })) }),
    tables: ['records', 'companies', 'record_state', 'record_links'],
    actionClass: 'reversible',
    permission: { module: 'companies', action: 'create' },
    examples: [{ contactIds: [EXAMPLE_ID] }, { contactIds: [EXAMPLE_ID], domain: 'northwind.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.contactIds)];
      const own = new Set(ids);
      const later = [...new Set(input.later ?? [])].filter((id) => !own.has(id));
      if (input.companyId !== undefined) {
        if (input.domain !== undefined) throw invalid('companyId', 'Give a companyId or a domain, not both.');
        await takeRecords(db, place, [input.companyId, ...ids, ...later], [input.companyId, ...ids, ...later]);
        for (const id of ids) await visibleContact(context, place, id);
        return linkToCompany(context, db, place, ids, input.companyId);
      }
      let given: string | null = null;
      if (input.domain !== undefined) {
        given = checkedDomain(input.domain);
        if (WEBMAIL.includes(given)) throw invalid('domain', `${given} is a public webmail domain, which never matches or makes a Company.`);
      }
      const { wanted, holders } = await takeAgain(db, 'The Companies with these domains are being changed. Link these Contacts again.', async () => {
        const all = [...ids, ...later];
        const firstRead = await wantedDomains(db, place, all, given);
        const taken = new Set(await companiesHolding(db, place, [...new Set(firstRead.values())]));
        await takeRecords(db, place, [...taken, ...all], [...taken, ...all]);
        for (const id of ids) await visibleContact(context, place, id);
        const domains = await wantedDomains(db, place, all, given);
        const held = new Map<string, string | null>();
        for (const domain of [...new Set(domains.values())].sort()) {
          const holder = await domainHolder(db, place, domain);
          if (holder !== null && !taken.has(holder)) return MOVED_SINCE;
          held.set(domain, holder);
        }
        const linking = new Map<string, string>();
        for (const id of ids) {
          const domain = domains.get(id);
          if (domain !== undefined) linking.set(id, domain);
        }
        return { wanted: linking, holders: held };
      });
      if (wanted.size === 0) return kept(context, { links: [] });
      const label = await labelFor(context, db, place, (await loadSettings(db, place)).linkLabelId);
      const contactFirst = label.fromKind === CONTACT;

      const existing = await liveLinks(db, place, label.id, [...wanted.keys()]);
      const contactSide = (l: { from: string; to: string }) => (contactFirst ? l.from : l.to);
      const contactOne = contactFirst ? !label.fromMany : !label.toMany;
      const companyOne = contactFirst ? !label.toMany : !label.fromMany;
      const linkedContacts = new Set(existing.map(contactSide));

      const byDomain = new Map<string, string[]>();
      for (const [contactId, domain] of wanted) {
        if (contactOne && linkedContacts.has(contactId)) continue;
        byDomain.set(domain, [...(byDomain.get(domain) ?? []), contactId]);
      }
      const out: { contactId: string; companyId: string; companyAdded: boolean }[] = [];
      const pairs: { fromId: string; toId: string; labelId: string }[] = [];
      for (const domain of [...byDomain.keys()].sort()) {
        const contactIds = byDomain.get(domain) ?? [];
        let companyId = holders.get(domain) ?? null;
        const added = companyId === null;
        if (given !== null && companyId !== null) await refuseUnseen(context, place, companyId, given);
        if (companyId === null) {
          companyId = await addCompany(context, db, place, { name: domain, domain, phone: null, email: null, city: null, address: null, autoCreated: true }, {});
        }
        const taken = await liveLinks(db, place, label.id, [companyId]);
        let companyFree = !companyOne || taken.every((l) => (contactFirst ? l.to : l.from) !== companyId);
        for (const contactId of contactIds) {
          if (taken.some((l) => contactSide(l) === contactId)) continue;
          if (!companyFree) break;
          pairs.push(contactFirst ? { fromId: contactId, toId: companyId, labelId: label.id } : { fromId: companyId, toId: contactId, labelId: label.id });
          out.push({ contactId, companyId, companyAdded: added });
          if (companyOne) companyFree = false;
        }
      }
      if (pairs.length === 0) return kept(context, { links: [] });
      for (const made of await addLinks(db, place, pairs)) changed(context, 'link', made.id, null, { value: linkSnapshot(made), version: made.version });
      return { links: out };
    },
  });
  const batchHolders = recordTool({
    name: 'companies.contacts.holders',
    title: 'Find the Companies a batch of new Contacts may link to',
    description: "For adding prospects to the CRM with automatic Company links enabled. The caller takes these Companies before the Contacts, then checks the domains again under their locks. It never hands these ids to its caller.",
    input: z.object({ emails: z.array(z.string().max(320)).max(100), hold: z.boolean() }),
    output: z.object({ ids: z.array(Id) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'create' },
    nestedIn: ['prospects.add-to-crm'],
    examples: [{ emails: ['lee@example.com'], hold: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await loadSettings(db, place)).autoLink) return { ids: [] };
      const domains = [...new Set(input.emails.flatMap((email) => businessDomain(email) ?? []))].sort();
      if (!input.hold) return { ids: await companiesHolding(db, place, domains) };
      const ids: string[] = [];
      for (const domain of domains) {
        const id = await domainHolder(db, place, domain);
        if (id !== null) ids.push(id);
      }
      if (domains.length > 0) await lockStandardLinkLabel(db, place, CONTACT, KIND);
      return { ids };
    },
  });
  return [link, batchHolders];
}

async function linkToCompany(context: ToolContext, db: ClientBase, place: Place, contactIds: readonly string[], companyId: string): Promise<{ links: { contactId: string; companyId: string; companyAdded: boolean }[] }> {
  const record = (await findRecords(db, place, [companyId])).get(companyId);
  if (!record || record.kind !== KIND || record.deletedAt !== null || !(await seenIds(context, place, [record])).has(companyId)) throw notFound();
  const label = await labelFor(context, db, place, (await loadSettings(db, place)).linkLabelId);
  const contactFirst = label.fromKind === CONTACT;
  const contactOne = contactFirst ? !label.fromMany : !label.toMany;
  const companyOne = contactFirst ? !label.toMany : !label.fromMany;
  const existing = await liveLinks(db, place, label.id, [...contactIds, companyId]);
  const contactSide = (l: { from: string; to: string }) => (contactFirst ? l.from : l.to);
  const companySide = (l: { from: string; to: string }) => (contactFirst ? l.to : l.from);
  let companyFree = !companyOne || !existing.some((l) => companySide(l) === companyId);
  const pairs: { fromId: string; toId: string; labelId: string }[] = [];
  const out: { contactId: string; companyId: string; companyAdded: boolean }[] = [];
  for (const contactId of contactIds) {
    if (existing.some((l) => contactSide(l) === contactId && companySide(l) === companyId)) continue;
    if (contactOne && existing.some((l) => contactSide(l) === contactId)) continue;
    if (!companyFree) break;
    pairs.push(contactFirst ? { fromId: contactId, toId: companyId, labelId: label.id } : { fromId: companyId, toId: contactId, labelId: label.id });
    out.push({ contactId, companyId, companyAdded: false });
    if (companyOne) companyFree = false;
  }
  if (pairs.length === 0) return kept(context, { links: [] });
  for (const made of await addLinks(db, place, pairs)) changed(context, 'link', made.id, null, { value: linkSnapshot(made), version: made.version });
  return { links: out };
}

async function wantedDomains(db: ClientBase, place: Place, ids: readonly string[], given: string | null): Promise<Map<string, string>> {
  const emails = given === null ? await standardValues(db, place, CONTACT, ids, ['email']) : new Map<string, Record<string, unknown>>();
  const wanted = new Map<string, string>();
  for (const id of ids) {
    const email = emails.get(id)?.['email'];
    const domain = given ?? businessDomain(typeof email === 'string' ? email : null);
    if (domain !== null) wanted.set(id, domain);
  }
  return wanted;
}

async function companiesHolding(db: ClientBase, place: Place, domains: readonly string[]): Promise<string[]> {
  if (domains.length === 0) return [];
  const found = await rows<{ id: string }>(
    db,
    `SELECT c.id FROM companies c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id AND r.deleted_at IS NULL
     WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.domain = ANY ($3::text[])`,
    [place.subAccountId, place.accountId, [...domains]],
  );
  return found.map((r) => r.id);
}

async function refuseUnseen(context: ToolContext, place: Place, companyId: string, domain: string): Promise<void> {
  const record = (await findRecords(dbOf(context), place, [companyId])).get(companyId);
  if (record && (await seenIds(context, place, [record])).has(companyId)) return;
  throw invalid('domain', `A Company you may not see has the domain ${domain}, so these Contacts cannot be linked to it.`);
}

async function visibleContact(context: ToolContext, place: Place, id: string): Promise<string> {
  const record = await visibleRecord(context, place, id);
  if (record.kind !== CONTACT) throw notFound();
  return record.id;
}
