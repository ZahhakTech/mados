// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ONE_TO_ONE, R, VIEW_ONLY, ada, bob, call, company, companyLabel, done, fabrikam, forbidden, label, loggedBy, mentions, northwind, opportunity, pipeline, properties, property, refused, rest,
  undoLast, withRole,
} from '../_support/crm.ts';
import * as M from '../contracts/marketing.ts';
import { AFFILIATE_TOOLS, affiliate, program } from '../marketing/affiliates-support.ts';

async function linksOf(h: Harness, expect: Expect, recordId: string) {
  return (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId }, 'listing links')).links.map((l) => [l.other.id, l.label]);
}

const LABELS = ['records.link-labels.list', 'records.link-labels.create', 'records.links.list'];

export const uses: BindingFile['uses'] = {
  'records.link.add.ac1': [...LABELS, 'contacts.create'],
  'records.link.add.ac3': [...LABELS, 'contacts.create'],
  'records.link.add.ac4': [...LABELS, 'contacts.create'],
  'records.link.add.ac6': [...LABELS, 'activity-log.undo', 'contacts.create'],
  'records.link.add.ac2': [...LABELS, 'contacts.create', 'companies.create'],
  'records.link.add.ac5': [...LABELS, 'contacts.create', 'companies.create'],
  'records.link.add.ac7': [...LABELS, 'contacts.create', 'custom-objects.create', 'custom-objects.records.create'],
  'records.link.add.ac8': [...LABELS, 'contacts.create', 'custom-objects.create', 'custom-objects.records.create'],
  'records.link.add.ac9': [...LABELS, 'contacts.create', 'companies.create', 'pipelines.create', 'opportunities.create'],
  'records.link.add.ac10': [...AFFILIATE_TOOLS, 'records.links.list', 'affiliates.list'],
};

export default {
  'records.link.add.ac10': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20);
    const { affiliate: a, contact: adaContact } = await affiliate(h, expect, partners.id, 'Ada');
    const sam = rest(h, 'Sam');
    const opened = await done(expect, sam, M.AffiliateGet, { id: a.id }, "opening Ada's affiliate Record");
    const links = (await done(expect, sam, R.LinkList, { recordId: a.id }, "the affiliate Record's links")).links;
    expect.ok(links.some((l) => l.other.id === adaContact.id && l.other.kind === 'contact'), `it is linked to Ada (${JSON.stringify(links.map((l) => [l.other.kind, l.label]))})`);
    const onAda = (await done(expect, sam, R.LinkList, { recordId: adaContact.id }, "Ada's links")).links;
    expect.ok(onAda.some((l) => l.other.id === a.id && l.other.kind === 'affiliate'), `Ada's page shows the affiliate Record (${JSON.stringify(onAda.map((l) => [l.other.kind, l.label]))})`);
    const card = (await done(expect, sam, M.AffiliateList, { contactId: adaContact.id }, "the affiliate card on Ada's page")).affiliates.find((x) => x.id === a.id);
    expect.ok(card !== undefined && card.referralUrl.length > 0 && card.referralUrl === opened.referralUrl, `with its referral link (${card?.referralUrl ?? 'none'})`);
  },
  'records.link.add.ac1': async ({ h, expect }) => {
    const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const [a, b] = [await ada(h, expect), await bob(h, expect)];
      const link = await done(expect, d, R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }, `linking Ada to Bob over ${d.surface}`);
      expect.equal(await linksOf(h, expect, a.id), [[b.id, 'spouse']], "Ada's page shows Bob under spouse");
      expect.equal(await linksOf(h, expect, b.id), [[a.id, 'spouse']], "Bob's page shows Ada under spouse");
      await loggedBy(h, expect, link.id, 'Sam', 'linking');
    }
  },
  'records.link.add.ac3': async ({ h, expect }) => {
    const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }), `over ${d.surface}`);
    });
    expect.equal(await linksOf(h, expect, a.id), [], 'nothing is written');
  },
  'records.link.add.ac4': async ({ h, expect }) => {
    const employee = await label(h, expect, 'employee', { fromKind: 'contact', toKind: 'company', otherName: 'employer' });
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    const message = refused(expect, await call(rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: b.id, labelId: employee.id }), 'invalid_input', 'linking Ada to Bob as employee', 'labelId');
    mentions(expect, message, ['employee', 'contact', 'compan'], 'the error names the label and the kinds it joins');
    expect.equal(await linksOf(h, expect, a.id), [], 'nothing is written');
  },
  'records.link.add.ac6': async ({ h, expect }) => {
    const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    const sam = rest(h, 'Sam');
    const link = await done(expect, sam, R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }, 'linking');
    await done(expect, sam, R.LinkRemove, { id: link.id }, 'removing the link');
    await undoLast(h, expect, sam, link.id, 'undoing');
    expect.equal([await linksOf(h, expect, a.id), await linksOf(h, expect, b.id)], [[[b.id, 'spouse']], [[a.id, 'spouse']]], 'the link is back on both pages');
  },
  'records.link.add.ac2': async ({ h, expect }) => {
    const [n, f] = [await northwind(h, expect), await fabrikam(h, expect)];
    const employee = await companyLabel(h, expect, 'employee');
    const advisor = await companyLabel(h, expect, 'advisor');
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, R.LinkAdd, { fromId: a.id, toId: n.id, labelId: employee.id }, 'linking Ada to Northwind as employee');
    await done(expect, sam, R.LinkAdd, { fromId: a.id, toId: f.id, labelId: advisor.id }, 'linking Ada to Fabrikam as advisor');
    const shown = (await done(expect, sam, R.LinkList, { recordId: a.id }, "reading Ada's links")).links.map((l) => [l.other.id, l.other.kind, l.labelId]).sort();
    expect.equal(shown, [[n.id, 'company', employee.id], [f.id, 'company', advisor.id]].sort(), 'Ada shows both Companies with their labels');
  },
  'records.link.add.ac5': async ({ h, expect }) => {
    const birch = await company(h, expect, 'Birch Bakery', {}, { subAccount: 'Birch' });
    const employee = await companyLabel(h, expect, 'employee');
    const a = await ada(h, expect);
    expect.refused(await call(rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: birch.id, labelId: employee.id }), 'not_found', "linking Ada to Birch's Company");
    expect.equal(await linksOf(h, expect, a.id), [], 'no link is written');
  },
  'records.link.add.ac7': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await companyLabel(h, expect, 'seller', o.kind);
    const [a, rue] = [await ada(h, expect), await property(h, expect, o, '12 Rue Royale')];
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: rue.id, labelId: seller.id }, "linking '12 Rue Royale' to Ada as seller");
    expect.equal(await linksOf(h, expect, rue.id), [[a.id, 'seller']], "'12 Rue Royale' shows Ada as seller");
    expect.equal((await linksOf(h, expect, a.id)).map(([id]) => id), [rue.id], "Ada's page shows the property");
  },
  'records.link.add.ac8': async ({ h, expect }) => {
    const acme = await properties(h, expect);
    const seller = await companyLabel(h, expect, 'seller', acme.kind);
    const rue = await property(h, expect, acme, '12 Rue Royale');
    const birch = await properties(h, expect, { subAccount: 'Birch' });
    const theirs = await property(h, expect, birch, '3 Birch Lane', {}, {}, undefined, 'Birch');
    expect.refused(await call(rest(h, 'Sam'), R.LinkAdd, { fromId: theirs.id, toId: rue.id, labelId: seller.id }), 'not_found', "linking '12 Rue Royale' to Birch's Record");
    expect.refused(await call(rest(h, 'Sam'), R.LinkAdd, { fromId: rue.id, toId: theirs.id, labelId: seller.id }), 'not_found', 'and the other way round');
    expect.equal(await linksOf(h, expect, rue.id), [], 'no link is written');
  },
  'records.link.add.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const n = await northwind(h, expect);
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id });
    const buyer = await label(h, expect, 'buyer', { fromKind: 'company', toKind: 'opportunity', otherName: 'purchase' });
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: n.id, toId: deal.id, labelId: buyer.id }, "linking 'Ada website' to Northwind as buyer");
    expect.ok((await linksOf(h, expect, deal.id)).some(([id, name]) => id === n.id && name === 'buyer'), "'Ada website' shows Northwind as buyer");
    expect.ok((await linksOf(h, expect, n.id)).some(([id]) => id === deal.id), "Northwind's page lists the Opportunity");
  },
} satisfies Bindings;
