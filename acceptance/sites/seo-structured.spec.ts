// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { product, usd } from '../_support/payments.ts';
import {
  ADMIN, BIRCH_ADMIN, NO_PUBLISH, OWNER, S, USER, addPage, addressOf, asKim, c, call, done, firstPage, forbiddenEach, getProject, heading, open, pageOf, project,
  publish, refused, rest, savePage, section, siteWith, web, type Project,
} from './helpers.ts';
import { ACME_ADDRESS, WEEKDAYS, acmeProfile, claimsRatings, ofType } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update'];

export const uses: BindingFile['uses'] = {
  'sites.seo.structured.ac1': [...BASE, 'clients.update', 'settings.business-hours.set'],
  'sites.seo.structured.ac2': [...BASE, 'clients.get'],
  'sites.seo.structured.ac3': BASE,
  'sites.seo.structured.ac4': BASE,
  'sites.seo.structured.ac5': [...BASE, 'payments.products.create', 'sites.store.update'],
  'sites.seo.structured.ac6': [...BASE, 'clients.update', 'settings.business-hours.set'],
  'sites.seo.structured.ac7': BASE,
  'sites.seo.structured.ac8': BASE,
};

type H = Parameters<typeof rest>[0];

const LOCAL_BUSINESS = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'LocalBusiness',
  name: 'Acme Plumbing',
  address: { '@type': 'PostalAddress', streetAddress: '3 Quai Saint-Antoine', addressLocality: 'Lyon', postalCode: '69002', addressCountry: 'FR' },
});

const QUESTIONS = [
  { question: 'Do you repair boilers at weekends?', answer: 'Yes, on Saturdays from 9 to 5.' },
  { question: 'How soon can you come?', answer: 'Usually the same day in Lyon.' },
];

const faq = (items: readonly { question: string; answer: string }[]) => c('faq', { title: 'Questions', items: items.map((x) => ({ ...x })) });

async function homeOf(h: H, live: Project & { live: NonNullable<Project['live']> }): Promise<string> {
  return (await open(h, addressOf(live, '/'))).body;
}

export default {
  'sites.seo.structured.ac1': async ({ h, expect }) => {
    await acmeProfile(h, expect);
    const live = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/services'], ADMIN), ADMIN);
    const html = await homeOf(h, live);
    const site = ofType(html, 'WebSite');
    expect.equal(site.length, 1, 'the home page describes the Site once');
    expect.equal(site[0]?.['url'], addressOf(live, '/'), "with the Site's address");
    const business = ofType(html, 'LocalBusiness');
    expect.equal(business.length, 1, `Acme is described as a local business (${JSON.stringify(ofType(html, 'Organization'))})`);
    const acme = business[0] ?? {};
    expect.equal(acme['name'], h.world.subAccount('Acme').name, "with Acme's name");
    const address = (acme['address'] ?? {}) as Record<string, unknown>;
    expect.equal([address['streetAddress'], address['addressLocality'], address['postalCode'], address['addressCountry']], [ACME_ADDRESS.lines[0], ACME_ADDRESS.city, ACME_ADDRESS.postalCode, ACME_ADDRESS.country], 'its address');
    const hours = ((acme['openingHoursSpecification'] ?? []) as Record<string, unknown>[]).map((x) => `${String(x['dayOfWeek']).replace(/^https?:\/\/schema\.org\//, '')} ${String(x['opens'])}-${String(x['closes'])}`);
    expect.equal(hours.sort(), ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((d) => `${d} 08:00-18:00`).sort(), `and its hours (${WEEKDAYS.length} weekdays)`);
    expect.ok(!claimsRatings(html), 'with no rating or review');
  },
  'sites.seo.structured.ac2': async ({ h, expect }) => {
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const profile = expect.done<{ name: string; address: unknown }>(await rest(h, OWNER, null).call('clients.get', { id: h.world.subAccount('Birch').id }), "reading Birch's profile");
    expect.equal(profile.address, null, 'Birch has no address');
    const made = await project(h, expect, 'website', 'Birch home', { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const live = await publish(h, expect, made, BIRCH_ADMIN, birch);
    const html = await homeOf(h, live);
    const org = ofType(html, 'Organization');
    expect.equal(org.length, 1, `the home page describes Birch as an organisation (${JSON.stringify(ofType(html, 'LocalBusiness'))})`);
    expect.equal(org[0]?.['name'], profile.name, "by Birch's name");
    expect.equal([ofType(html, 'LocalBusiness').length, org[0]?.['address']], [0, undefined], 'with no address and not as a local business');
  },
  'sites.seo.structured.ac3': async ({ h, expect }) => {
    let site = await project(h, expect, 'website', 'Acme home');
    await savePage(h, expect, site, firstPage(site).id, { path: '/', document: web([section(heading('Acme Plumbing'))]) });
    site = (await addPage(h, expect, site, 'Services', '/services', [section(heading('Our services'))])).project;
    site = (await addPage(h, expect, site, 'Boilers', '/services/boilers', [section(heading('Boiler repairs'))])).project;
    const live = await publish(h, expect, site);
    const crumbs = ofType((await open(h, addressOf(live, '/services/boilers'))).body, 'BreadcrumbList');
    expect.equal(crumbs.length, 1, '/services/boilers carries breadcrumbs');
    const trail = ((crumbs[0]?.['itemListElement'] ?? []) as Record<string, unknown>[]).map((x) => [x['position'], x['name'], x['item']]);
    expect.equal(trail, [
      [1, firstPage(live).name, addressOf(live, '/')],
      [2, 'Services', addressOf(live, '/services')],
      [3, 'Boilers', addressOf(live, '/services/boilers')],
    ], 'from home to services to boilers, with full addresses');
    expect.equal(ofType(await homeOf(h, live), 'BreadcrumbList').length, 0, 'the home page carries none');
  },
  'sites.seo.structured.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/faq', '/help']);
    await savePage(h, expect, site, pageOf(site, '/faq').id, { document: web([section(heading('Questions')), faq(QUESTIONS)]) });
    await savePage(h, expect, site, pageOf(site, '/help').id, { document: web([section(heading('Help')), faq(QUESTIONS)]) });
    const own = { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: [{ '@type': 'Question', name: 'Where are you based?', acceptedAnswer: { '@type': 'Answer', text: 'In Lyon.' } }] };
    await done(expect, rest(h, USER), S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/help').id, markup: JSON.stringify(own) }, "giving /help its own FAQ data");
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const faqs = ofType((await open(h, addressOf(live, '/faq'))).body, 'FAQPage');
    expect.equal(faqs.length, 1, '/faq describes an FAQ');
    const pairs = ((faqs[0]?.['mainEntity'] ?? []) as Record<string, unknown>[]).map((q) => [q['name'], (q['acceptedAnswer'] as Record<string, unknown> | undefined)?.['text']]);
    expect.equal(pairs, QUESTIONS.map((x) => [x.question, x.answer]), 'with those two questions and answers');
    const help = ofType((await open(h, addressOf(live, '/help'))).body, 'FAQPage');
    expect.equal(help.length, 1, '/help, whose own data is an FAQ, gets no second one');
    expect.equal((help[0]?.['mainEntity'] as unknown[] | undefined)?.length, 1, 'it keeps its own');
  },
  'sites.seo.structured.ac5': async ({ h, expect }) => {
    const boiler = await product(h, expect, { name: 'Boiler service', oneTime: usd(25), monthly: null });
    const store = await project(h, expect, 'store', 'Acme shop');
    await done(expect, rest(h, USER), S.StoreUpdate, { projectId: store.id, productIds: [boiler.id] }, 'choosing the product');
    const live = await publish(h, expect, store);
    const address = addressOf(live, `/products/${boiler.id}`);
    const html = (await open(h, address)).body;
    const found = ofType(html, 'Product');
    expect.equal(found.length, 1, 'the page describes a product');
    expect.equal(found[0]?.['name'], 'Boiler service', 'by its name');
    const offers = found[0]?.['offers'];
    const offer = (Array.isArray(offers) ? offers[0] : offers) as Record<string, unknown> | undefined;
    expect.equal([offer?.['price'], offer?.['priceCurrency'], offer?.['availability'], offer?.['url']], ['25.00', 'USD', 'https://schema.org/InStock', address], 'its price to two decimals, its currency, in stock and its address');
    expect.ok(!claimsRatings(html), 'with no rating');
  },
  'sites.seo.structured.ac6': async ({ h, expect }) => {
    await acmeProfile(h, expect);
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact'], ADMIN);
    await done(expect, rest(h, ADMIN), S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/contact').id, markup: LOCAL_BUSINESS }, "naming the business in /contact's own data");
    const live = await publish(h, expect, await getProject(h, expect, site.id, ADMIN), ADMIN);
    const home = await homeOf(h, live);
    expect.equal([ofType(home, 'LocalBusiness').length, ofType(home, 'Organization').length], [0, 0], 'the home page adds no business of its own');
    expect.equal(ofType((await open(h, addressOf(live, '/contact'))).body, 'LocalBusiness').length, 1, "/contact keeps the page's own");
  },
  'sites.seo.structured.ac7': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    refused(expect, await call(rest(h, USER), S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/contact').id, markup: 'Open Monday to Friday, 8 till 6' }), 'invalid_input', 'own data that is not structured data', 'markup');
    const now = await getProject(h, expect, site.id);
    expect.equal(now.version, site.version, 'the page is unchanged');
  },
  'sites.seo.structured.ac8': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    await asKim(h, NO_PUBLISH, async (kim) => forbiddenEach(expect, await call(kim, S.ProjectPublish, { id: site.id }), 'publishing it'));
    expect.equal((await getProject(h, expect, site.id)).live, null, 'nothing goes live');
  },
} satisfies Bindings;
