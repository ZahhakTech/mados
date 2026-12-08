// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Driver, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (subAccount: string | null = null): Driver => rest(OWNER, subAccount);
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 400)}` : `${o.error.code}: ${o.error.message}`);
const stamp = newId().slice(-6);

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

type Obj = Record<string, unknown>;

interface Copied {
  kind: string;
  sourceId: string;
  newId: string;
  name: string;
}
interface JobOut {
  jobId: string;
  status: string;
  results: { subAccountId: string; status: string; copied: Copied[]; kept: { kind: string; name: string }[]; error: string | null; warnings?: string[] }[];
}

async function jobNow(jobId: string): Promise<JobOut> {
  const job = ok<{ jobs: JobOut[] }>(await owner().call('snapshots.history.get', { jobId }), 'reading the job').jobs[0];
  if (!job) throw new Error(`the job ${jobId} is not in the history`);
  return job;
}

async function applied(tool: 'snapshots.apply' | 'snapshots.update-applied', input: Obj, what: string): Promise<JobOut> {
  const started = ok<{ jobId: string }>(await owner().call(tool, input), what);
  const job = await jobNow(started.jobId);
  for (const r of job.results) if (r.status !== 'done') throw new Error(`${what}: ${JSON.stringify(r)}`);
  return job;
}

const DOC = [
  { type: 'heading', props: { text: 'Welcome to the clinic' } },
  { type: 'text', props: { text: 'Hi {{contact.first_name|there}}, glad you are here.' } },
  { type: 'button', props: { text: 'Book a visit', href: 'https://acme.example/book' } },
];
const DOC_BODY = { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: 'Care plan agreement' } }, { type: 'signature', props: { signer: 'Client' } }] };
const HARBOR_PRIMARY = '#c0ffee';
const LANTERN_PRIMARY = '#5a2d82';

interface Source {
  email: string;
  snippet: string;
  document: string;
  priceId: string;
  taxId: string;
  adAccount: string;
  adCampaign: string;
  ad: string;
  knowledge: string;
  article: string;
  widget: string;
  reviewSource: string;
  calendar: string;
  group: string;
  link: string;
  linkUrl: string;
  object: string;
  workflow: string;
  contactName: string;
  contactEmail: string;
  names: Record<string, string>;
}
let src: Source;
let lanternId = '';
let snapId = '';
let firstJob: JobOut;

const before: Record<string, Record<string, number>> = {};

async function customerData(place: string): Promise<Record<string, number>> {
  const d = owner(place);
  const contacts = ok<{ contacts: unknown[] }>(await d.call('contacts.list', { limit: 500 }), `${place}'s Contacts`);
  const conversations = ok<{ conversations: unknown[] }>(await d.call('conversations.list', {}), `${place}'s conversations`);
  const reviews = ok<{ reviews: unknown[] }>(await d.call('reviews.list', { limit: 200 }), `${place}'s reviews`);
  const sources = ok<{ sources: unknown[] }>(await d.call('review-sources.list', {}), `${place}'s review sites`);
  const emails = ok<{ emails: unknown[] }>(await d.call('email-logs.list', { limit: 200 }), `${place}'s email log`);
  return { contacts: contacts.contacts.length, conversations: conversations.conversations.length, reviews: reviews.reviews.length, reviewSites: sources.sources.length, emails: emails.emails.length };
}

async function makeSource(): Promise<Source> {
  const acme = owner('Acme');
  const name = (what: string) => `${what} ${stamp}`;
  const names: Record<string, string> = {};
  const named = (key: string, what: string) => (names[key] = name(what));

  const contact = ok<{ id: string }>(await acme.call('contacts.create', { firstName: 'Odette', lastName: `Marchetti${stamp}`, email: `odette.${stamp}@acme.example` }), 'an Acme Contact');
  ok(
    await acme.call('conversations.calls.add', { contactId: contact.id, from: '+12025550143', to: '+14155550100', call: { callId: newId(), direction: 'inbound', result: 'missed' } }),
    "a missed call in Odette's conversation",
  );

  const email = ok<{ id: string }>(await acme.call('email-templates.create', { name: named('email', 'Welcome email'), subject: 'Welcome to Acme', document: DOC }), 'the email template');
  ok(await acme.call('email-templates.send-test', { id: email.id, to: [`odette.${stamp}@acme.example`] }), 'a send of it');
  const snippet = ok<{ id: string }>(await acme.call('conversations.snippets.create', { name: named('snippet', 'Opening hours'), body: 'Hi {{contact.first_name|there}}, we open at 9am.', folder: 'Front desk' }), 'the snippet');

  const product = ok<{ prices: { id: string }[] }>(await acme.call('payments.products.create', { name: name('Care plan'), prices: [{ amount: { amountMicros: 50_000_000, currency: 'USD' } }] }), 'a product');
  const priceId = product.prices[0]?.id ?? '';
  const tax = ok<{ id: string }>(await acme.call('payments.taxes.create', { label: name('Sales tax'), rateBps: 800 }), 'a tax rate');
  const document = ok<{ id: string }>(
    await acme.call('payments.documents.templates.create', {
      title: named('document', 'Care plan agreement'),
      body: DOC_BODY,
      items: [
        { priceId, quantity: 1, taxRateId: tax.id },
        { description: 'Setup visit', unitAmount: { amountMicros: 20_000_000, currency: 'USD' }, quantity: 1, taxRateId: tax.id },
      ],
      payment: 'invoice-after',
    }),
    'the document template',
  );

  const ads = h.fakes.marketing.ads.code({ accounts: 1 });
  const adAccount = ok<{ adAccount: { id: string } | null }>(await acme.call('ad-accounts.connect', { network: 'fake-ads', code: ads.code }), 'connecting an ad account').adAccount?.id ?? '';
  const adCampaign = ok<{ id: string }>(await acme.call('ad-campaigns.create', { adAccountId: adAccount, name: name('Spring check-up'), objective: 'leads', budget: { kind: 'daily', amountMicros: 20_000_000 } }), 'drafting an Ad campaign');
  const ad = ok<{ id: string }>(await acme.call('ad-templates.create', { adCampaignId: adCampaign.id, name: named('ad', 'New patient check-up'), category: 'Dentist', tags: ['spring'] }), 'the ad template');

  const knowledge = ok<{ id: string }>(
    await acme.call('knowledge-bases.create', {
      name: named('knowledge', 'Clinic FAQ'),
      sources: [
        { kind: 'qa', question: 'Do you open on Sundays?', answer: 'No, we open Monday to Saturday.' },
        { kind: 'text', name: 'Parking', text: 'Free parking behind the clinic.' },
      ],
    }),
    'the knowledge base',
  );
  ok(await acme.call('knowledge-bases.tables.import', { id: knowledge.id, name: 'Prices', csv: 'Service,Price\nCheck-up,60\nCleaning,90\n' }), 'its price table');

  const article = ok<{ id: string }>(await acme.call('help-articles.create', { title: named('article', 'How to reschedule'), body: '<p>Use the link in your confirmation.</p>', category: 'Visits', status: 'published' }), 'the help article');

  const profile = h.fakes.marketing.reviews.profile({ name: name('Acme on Fake Reviews'), reviews: [{ rating: 5, body: `Lovely clinic ${stamp}.`, author: 'Rae Holt' }, { rating: 4, body: `Kind staff ${stamp}.`, author: 'Ian Vale' }] });
  const connected = ok<{ source: { id: string } | null }>(await acme.call('review-sources.connect', { site: 'fake-reviews', code: profile.code }), 'connecting a review site');
  const reviewSource = connected.source?.id ?? '';
  const widget = ok<{ id: string }>(await acme.call('review-widgets.create', { name: named('widget', 'Home page reviews'), sourceIds: [reviewSource], minRating: 4, maxReviews: 12, layout: 'grid', aiSummary: true }), 'the review widget');
  ok(await acme.call('review-widgets.update', { id: widget.id, status: 'published' }), 'publishing the widget');
  await acme.call('review-widgets.summary.refresh', { id: widget.id });

  const calendar = ok<{ id: string }>(await acme.call('calendars.create', { name: named('calendar', 'Check-ups'), timeZone: 'UTC' }), 'the Calendar');
  const group = ok<{ id: string }>(await acme.call('calendars.groups.create', { name: named('group', 'All visits'), calendarIds: [calendar.id] }), 'the Calendar group');

  const linkUrl = `https://acme.example/spring-${stamp}`;
  const link = ok<{ link: { id: string } | null }>(await acme.call('links.create', { kind: 'trigger', name: named('link', 'Spring offer link'), destination: { url: linkUrl } }), 'the trigger link').link?.id ?? '';

  const made = ok<{ object: { id: string } | null }>(
    await acme.call('custom-objects.create', { singular: `Vehicle ${stamp}`, plural: named('object', 'Vehicles'), nameField: { name: 'Plate' }, fields: [{ name: 'Make', type: 'text' }] }),
    'the custom object',
  );
  const object = made.object?.id ?? '';
  const objectNow = ok<{ nameFieldKey: string }>(await acme.call('custom-objects.get', { id: object }), 'reading the custom object');
  ok(await acme.call('custom-objects.records.create', { objectId: object, fields: { [objectNow.nameFieldKey]: `PLATE${stamp}` } }), 'a Record of it');

  const workflow = ok<{ id: string }>(
    await acme.call('workflows.create', {
      name: named('workflow', 'Welcome journey'),
      type: 'marketing',
      from: {
        format: 1,
        triggers: [
          { id: 'clicked', kind: 'email.clicked', options: { templateId: email.id }, filter: null, start: 'mail' },
          { id: 'signed', kind: 'document.signed', options: { templateId: document.id }, filter: null, start: 'mail' },
          { id: 'link', kind: 'trigger-link.clicked', options: { linkId: link }, filter: null, start: 'mail' },
        ],
        steps: [{ id: 'mail', kind: 'send', channel: 'email', emailTemplateId: email.id, next: null }],
        settings: {},
      },
    }),
    'the workflow',
  );

  return {
    email: email.id,
    snippet: snippet.id,
    document: document.id,
    priceId,
    taxId: tax.id,
    adAccount,
    adCampaign: adCampaign.id,
    ad: ad.id,
    knowledge: knowledge.id,
    article: article.id,
    widget: widget.id,
    reviewSource,
    calendar: calendar.id,
    group: group.id,
    link,
    linkUrl,
    object,
    workflow: workflow.id,
    contactName: `Marchetti${stamp}`,
    contactEmail: `odette.${stamp}@acme.example`,
    names,
  };
}

const KIND_OF: Record<string, string> = {
  email: 'email-template',
  snippet: 'snippet',
  document: 'document-template',
  ad: 'ad-template',
  knowledge: 'knowledge-base',
  article: 'help-article',
  widget: 'review-widget',
  group: 'calendar-group',
  link: 'trigger-link',
  object: 'custom-object',
  workflow: 'workflow',
};

function chosen(): { kind: string; id: string }[] {
  return Object.entries(KIND_OF).map(([key, kind]) => ({ kind, id: (src as unknown as Record<string, string>)[key] ?? '' }));
}

function copyOf(job: JobOut, place: string, kind: string, sourceId: string): string {
  const result = job.results.find((r) => r.subAccountId === sub(place));
  const found = result?.copied.find((c) => c.kind === kind && c.sourceId === sourceId);
  if (!found) throw new Error(`no ${kind} ${sourceId} copied into ${place}: ${JSON.stringify(result)}`);
  return found.newId;
}

async function linkHostOf(brandId: string): Promise<string> {
  const brands = ok<{ brands: { id: string; linkHost: string; appHost: string }[] }>(await owner().call('brands.list', {}), 'listing Brands').brands;
  const brand = brands.find((b) => b.id === brandId);
  if (!brand) throw new Error(`no Brand ${brandId}`);
  return brand.linkHost;
}

async function appHostOf(brandId: string): Promise<string> {
  const brands = ok<{ brands: { id: string; linkHost: string; appHost: string }[] }>(await owner().call('brands.list', {}), 'listing Brands').brands;
  return brands.find((b) => b.id === brandId)?.appHost ?? '';
}

const hostOf = (url: string): string => new URL(url.includes('://') ? url : `https://${url}`).host;

beforeAll(async () => {
  h = await boot({ tools: defaultTools });
  ok(await owner().call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
  ok(await owner().call('brands.update', { id: h.world.brand('Harbor Digital').id, colours: { primary: HARBOR_PRIMARY } }), "Harbor Digital's colours");
  src = await makeSource();
  const lantern = ok<{ id: string }>(await owner().call('brands.create', { name: `Lantern ${stamp}`, colours: { primary: LANTERN_PRIMARY } }), 'the Lantern Brand');
  lanternId = lantern.id;
  ok(await owner().call('clients.update', { id: sub('Birch'), brandId: lanternId }), 'moving Birch into Lantern');
  for (const place of ['Birch', 'Cedar']) before[place] = await customerData(place);
  const snap = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Clinic kit ${stamp}`, fromSubAccountId: sub('Acme'), items: chosen() }), 'the Snapshot');
  snapId = snap.id;
  firstJob = await applied('snapshots.apply', { id: snapId, subAccountIds: [sub('Birch'), sub('Cedar')] }, 'applying it to Birch and Cedar');
}, 15 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('(a) a Snapshot of every template kind applied to Birch and Cedar', () => {
  it('lands each kind in both, with a Calendar the group needs brought along', () => {
    for (const place of ['Birch', 'Cedar']) {
      const result = firstJob.results.find((r) => r.subAccountId === sub(place));
      const kinds = new Set((result?.copied ?? []).map((c) => c.kind));
      expect([...kinds].sort(), `${place}: the kinds copied`).toEqual(expect.arrayContaining([...Object.values(KIND_OF), 'calendar']));
    }
  });

  it("rewrites the workflow's email step, email and document triggers and trigger link trigger to each Sub-account's own copies", async () => {
    for (const place of ['Birch', 'Cedar']) {
      const wf = ok<{ draft: { triggers: { id: string; options: Obj }[]; steps: Obj[] } }>(await owner(place).call('workflows.get', { id: copyOf(firstJob, place, 'workflow', src.workflow) }), `${place}'s workflow`);
      const trig = (id: string) => wf.draft.triggers.find((t) => t.id === id)?.options ?? {};
      const step = wf.draft.steps.find((s) => s['id'] === 'mail') ?? {};
      expect(
        { step: step['emailTemplateId'], clicked: trig('clicked')['templateId'], signed: trig('signed')['templateId'], link: trig('link')['linkId'] },
        `${place}: the workflow's references`,
      ).toEqual({
        step: copyOf(firstJob, place, 'email-template', src.email),
        clicked: copyOf(firstJob, place, 'email-template', src.email),
        signed: copyOf(firstJob, place, 'document-template', src.document),
        link: copyOf(firstJob, place, 'trigger-link', src.link),
      });
    }
  });

  it("points each Sub-account's Calendar group at its own copy of the Calendar", async () => {
    for (const place of ['Birch', 'Cedar']) {
      const groups = ok<{ groups: { id: string; calendarIds: string[] }[] }>(await owner(place).call('calendars.groups.list', {}), `${place}'s groups`).groups;
      const group = groups.find((g) => g.id === copyOf(firstJob, place, 'calendar-group', src.group));
      expect(group?.calendarIds, `${place}: the group's Calendars`).toEqual([copyOf(firstJob, place, 'calendar', src.calendar)]);
    }
  });

  it('carries each item as the source holds it: snippet, help article (a draft), knowledge base content, custom object fields, ad tree', async () => {
    const acme = owner('Acme');
    const kbSource = ok<{ sources: unknown[]; tables: unknown[] }>(await acme.call('knowledge-bases.export', { id: src.knowledge }), "Acme's knowledge base");
    const adSource = ok<{ definition: unknown; network: string; objective: string }>(await acme.call('ad-templates.get', { id: src.ad }), "Acme's ad template");
    for (const place of ['Birch', 'Cedar']) {
      const d = owner(place);
      const snippets = ok<{ snippets: { id: string; body: string; folder: string | null }[] }>(await d.call('conversations.snippets.list', {}), `${place}'s snippets`).snippets;
      const snip = snippets.find((s) => s.id === copyOf(firstJob, place, 'snippet', src.snippet));
      const art = ok<{ status: string; body: string; category: string | null }>(await d.call('help-articles.get', { id: copyOf(firstJob, place, 'help-article', src.article) }), `${place}'s article`);
      const kb = ok<{ sources: unknown[]; tables: unknown[] }>(await d.call('knowledge-bases.export', { id: copyOf(firstJob, place, 'knowledge-base', src.knowledge) }), `${place}'s knowledge base`);
      const obj = ok<{ fields: { name: string }[] }>(await d.call('custom-objects.get', { id: copyOf(firstJob, place, 'custom-object', src.object) }), `${place}'s custom object`);
      const ad = ok<{ definition: unknown; network: string; objective: string }>(await d.call('ad-templates.get', { id: copyOf(firstJob, place, 'ad-template', src.ad) }), `${place}'s ad template`);
      expect(
        { snippet: [snip?.body, snip?.folder], article: [art.status, art.category], kb: [kb.sources, kb.tables], fields: obj.fields.map((f) => f.name).sort(), ad: [ad.network, ad.objective, ad.definition] },
        `${place}: what the copies hold`,
      ).toEqual({
        snippet: ['Hi {{contact.first_name|there}}, we open at 9am.', 'Front desk'],
        article: ['draft', 'Visits'],
        kb: [kbSource.sources, kbSource.tables],
        fields: ['Make', 'Plate'],
        ad: [adSource.network, adSource.objective, adSource.definition],
      });
    }
  });

  it('copies no customer data: Contacts, conversations, reviews, review sites and custom object Records stay as they were', async () => {
    for (const place of ['Birch', 'Cedar']) {
      expect(await customerData(place), `${place}: customer data after the apply`).toEqual(before[place]);
      const records = ok<{ records: unknown[] }>(await owner(place).call('custom-objects.records.list', { objectId: copyOf(firstJob, place, 'custom-object', src.object) }), `${place}'s Records`);
      expect(records.records, `${place}: Records of the copied object`).toEqual([]);
      const found = ok<{ contacts: { id: string }[] }>(await owner(place).call('contacts.list', { filter: { field: 'email', op: 'contains', value: src.contactEmail } }), `${place}: Acme's Contact by email`);
      expect(found.contacts, `${place}: Acme's Contact`).toEqual([]);
    }
  });
});

describe("(c) Birch, moved to the Lantern Brand, gets copies of Lantern's own", () => {
  it("the email template renders in Lantern's colours, never Harbor Digital's, and names no sender or domain of the source", async () => {
    const copy = copyOf(firstJob, 'Birch', 'email-template', src.email);
    const birch = ok<{ html: string }>(await owner('Birch').call('email-templates.render', { id: copy }), "Birch's render");
    const acme = ok<{ html: string }>(await owner('Acme').call('email-templates.render', { id: src.email }), "Acme's render");
    const exported = ok<Obj>(await owner('Birch').call('email-templates.export', { id: copy }), "Birch's template as exported");
    const harborApp = await appHostOf(h.world.brand('Harbor Digital').id);
    expect(acme.html.toLowerCase(), "Acme's own render shows Harbor Digital's colour (so the check below means something)").toContain(HARBOR_PRIMARY);
    expect(
      { lantern: birch.html.toLowerCase().includes(LANTERN_PRIMARY), harbor: birch.html.toLowerCase().includes(HARBOR_PRIMARY), harborHost: birch.html.includes(harborApp), usesBrandStyles: exported['usesBrandStyles'], keys: Object.keys(exported).sort() },
      "Birch's copy",
    ).toEqual({ lantern: true, harbor: false, harborHost: false, usesBrandStyles: true, keys: ['document', 'id', 'name', 'subject', 'usesBrandStyles'] });
  });

  it("the trigger link's address is on Lantern's link domain, Cedar's on Harbor Digital's, and both lead where Acme's does", async () => {
    const lanternHost = await linkHostOf(lanternId);
    const harborHost = await linkHostOf(h.world.brand('Harbor Digital').id);
    const out: Record<string, unknown> = {};
    for (const place of ['Birch', 'Cedar']) {
      const l = ok<{ shortUrl: string; destination: Obj; kind: string }>(await owner(place).call('links.get', { id: copyOf(firstJob, place, 'trigger-link', src.link) }), `${place}'s trigger link`);
      out[place] = { host: hostOf(l.shortUrl), destination: l.destination, kind: l.kind };
    }
    expect(lanternHost, 'Lantern and Harbor Digital have different link hosts').not.toBe(harborHost);
    expect(out).toEqual({ Birch: { host: lanternHost, destination: { url: src.linkUrl }, kind: 'trigger' }, Cedar: { host: harborHost, destination: { url: src.linkUrl }, kind: 'trigger' } });
  });

  it("the review widget carries no review sites or summary, is a draft, and is served from Lantern's app host", async () => {
    const w = ok<{ sourceIds: string[]; summary: string | null; status: string; url: string; aiSummary: boolean; minRating: number; maxReviews: number; layout: string }>(
      await owner('Birch').call('review-widgets.get', { id: copyOf(firstJob, 'Birch', 'review-widget', src.widget) }),
      "Birch's widget",
    );
    const lanternApp = await appHostOf(lanternId);
    expect({ sourceIds: w.sourceIds, summary: w.summary, status: w.status, host: hostOf(w.url), parts: [w.aiSummary, w.minRating, w.maxReviews, w.layout] }).toEqual({
      sourceIds: [],
      summary: null,
      status: 'draft',
      host: hostOf(lanternApp),
      parts: [true, 4, 12, 'grid'],
    });
  });

  it('the document template names no catalogue price or tax rate, keeps the free line, and takes payment only for it', async () => {
    const t = ok<Obj & { items: Obj[]; payment: string }>(await owner('Birch').call('payments.documents.templates.get', { id: copyOf(firstJob, 'Birch', 'document-template', src.document) }), "Birch's document template");
    const text = JSON.stringify(t);
    expect({ price: text.includes(src.priceId), tax: text.includes(src.taxId), lines: t.items.map((l) => [l['description'], l['priceId'] ?? null, l['taxRateId'] ?? null]) }).toEqual({
      price: false,
      tax: false,
      lines: [['Setup visit', null, null]],
    });
  });

  it('the ad template names no ad account, Ad campaign or anything of the source Sub-account', async () => {
    const t = ok<Obj>(await owner('Birch').call('ad-templates.get', { id: copyOf(firstJob, 'Birch', 'ad-template', src.ad) }), "Birch's ad template");
    const text = JSON.stringify(t);
    expect({ account: text.includes(src.adAccount), campaign: text.includes(src.adCampaign), acme: text.includes(sub('Acme')), uses: t['uses'] }).toEqual({ account: false, campaign: false, acme: false, uses: 0 });
  });

  it("the knowledge base holds its content alone: nothing of Acme's Contacts or conversations", async () => {
    const kb = ok<Obj>(await owner('Birch').call('knowledge-bases.export', { id: copyOf(firstJob, 'Birch', 'knowledge-base', src.knowledge) }), "Birch's knowledge base");
    const text = JSON.stringify(kb);
    expect({ contact: text.includes(src.contactName), acme: text.includes(sub('Acme')) }).toEqual({ contact: false, acme: false });
  });
});

describe('(b) Acme changes every item and the Snapshot takes a version 2', () => {
  let update: JobOut;
  let preview: { subAccountId: string; changed: { kind: string; name: string }[]; editedLocally: { kind: string; name: string }[] }[] = [];
  let agent = '';

  beforeAll(async () => {
    const acme = owner('Acme');
    const birch = owner('Birch');
    ok(await birch.call('email-templates.update', { id: copyOf(firstJob, 'Birch', 'email-template', src.email), subject: 'Welcome to Birch' }), "Birch's own subject");
    ok(await birch.call('conversations.snippets.update', { id: copyOf(firstJob, 'Birch', 'snippet', src.snippet), body: 'Birch opens at 10am.' }), "Birch's own snippet words");
    ok(await birch.call('custom-objects.update', { id: copyOf(firstJob, 'Birch', 'custom-object', src.object), addFields: [{ name: 'Birch notes', type: 'text' }] }), "Birch's own field");
    agent = ok<{ id: string }>(
      await birch.call('live-ai-agents.create', { name: `Birch desk ${stamp}`, instructions: { prompt: 'Answer questions about the clinic.' }, knowledgeBaseIds: [copyOf(firstJob, 'Birch', 'knowledge-base', src.knowledge)] }),
      "Birch's agent",
    ).id;
    ok(await acme.call('email-templates.update', { id: src.email, subject: 'Welcome back to Acme' }), "Acme's subject");
    ok(await acme.call('conversations.snippets.update', { id: src.snippet, body: 'We open at 8am now.' }), "Acme's snippet words");
    ok(
      await acme.call('payments.documents.templates.update', {
        id: src.document,
        items: [
          { priceId: src.priceId, quantity: 1, taxRateId: src.taxId },
          { description: 'Setup visit', unitAmount: { amountMicros: 25_000_000, currency: 'USD' }, quantity: 1, taxRateId: src.taxId },
        ],
      }),
      "Acme's document lines",
    );
    ok(await acme.call('ad-templates.update', { id: src.ad, category: 'Orthodontist' }), "Acme's ad category");
    ok(await acme.call('knowledge-bases.sources.add', { id: src.knowledge, sources: [{ kind: 'qa', question: 'Do you see children?', answer: 'Yes, from age three.' }] }), "Acme's new pair");
    ok(await acme.call('help-articles.update', { id: src.article, body: '<p>Use the link in your confirmation, or call us.</p>' }), "Acme's article words");
    ok(await acme.call('review-widgets.update', { id: src.widget, minRating: 3 }), "Acme's widget rating");
    ok(await acme.call('links.update', { id: src.link, destination: { url: `${src.linkUrl}-v2` } }), "Acme's link destination");
    ok(await acme.call('custom-objects.update', { id: src.object, addFields: [{ name: 'Colour', type: 'text' }] }), "Acme's new field");
    ok(await acme.call('calendars.groups.update', { id: src.group, active: false }), "Acme's group switched off");
    ok(await owner().call('snapshots.update', { id: snapId }), 'version 2');
    preview = ok<{ results: typeof preview }>(await owner().call('snapshots.update-applied.preview', { id: snapId, version: 2, subAccountIds: [sub('Birch'), sub('Cedar')] }), 'the update preview').results;
    update = await applied(
      'snapshots.update-applied',
      {
        id: snapId,
        version: 2,
        subAccountIds: [sub('Birch'), sub('Cedar')],
        replace: [
          { subAccountId: sub('Birch'), kind: 'snippet', name: src.names['snippet'] ?? '' },
          { subAccountId: sub('Birch'), kind: 'custom-object', name: src.names['object'] ?? '' },
        ],
      },
      'updating Birch and Cedar to version 2',
    );
  }, 10 * 60_000);

  it("the preview names Birch's three edited copies, and none of Cedar's", () => {
    const edited = (place: string) => (preview.find((r) => r.subAccountId === sub(place))?.editedLocally ?? []).map((e) => e.kind).sort();
    expect({ Birch: edited('Birch'), Cedar: edited('Cedar') }).toEqual({ Birch: ['custom-object', 'email-template', 'snippet'], Cedar: [] });
  });

  it('replaces each changed copy in place: every id the first apply made is the one the update placed', () => {
    const cedar = (update.results.find((r) => r.subAccountId === sub('Cedar'))?.copied ?? []).map((c) => c.kind);
    expect(cedar, "Cedar's update replaced every changed kind").toEqual(
      expect.arrayContaining(['email-template', 'snippet', 'document-template', 'ad-template', 'knowledge-base', 'help-article', 'review-widget', 'calendar-group', 'trigger-link', 'custom-object']),
    );
    for (const place of ['Birch', 'Cedar']) {
      const result = update.results.find((r) => r.subAccountId === sub(place));
      for (const c of result?.copied ?? []) {
        expect(c.newId, `${place}: the ${c.kind} "${c.name}" keeps its id`).toBe(copyOf(firstJob, place, c.kind, c.sourceId));
      }
    }
  });

  it("Cedar takes every change; Birch keeps its own subject (not chosen to replace) and takes Acme's snippet (chosen)", async () => {
    const subject = async (place: string) => ok<{ subject: string }>(await owner(place).call('email-templates.export', { id: copyOf(firstJob, place, 'email-template', src.email) }), `${place}'s template`).subject;
    const snippet = async (place: string) =>
      ok<{ snippets: { id: string; body: string }[] }>(await owner(place).call('conversations.snippets.list', {}), `${place}'s snippets`).snippets.find((s) => s.id === copyOf(firstJob, place, 'snippet', src.snippet))?.body;
    const link = async (place: string) => ok<{ destination: Obj }>(await owner(place).call('links.get', { id: copyOf(firstJob, place, 'trigger-link', src.link) }), `${place}'s link`).destination;
    const article = async (place: string) => ok<{ body: string }>(await owner(place).call('help-articles.get', { id: copyOf(firstJob, place, 'help-article', src.article) }), `${place}'s article`).body;
    const widget = async (place: string) => ok<{ minRating: number }>(await owner(place).call('review-widgets.get', { id: copyOf(firstJob, place, 'review-widget', src.widget) }), `${place}'s widget`).minRating;
    const ad = async (place: string) => ok<{ category: string | null }>(await owner(place).call('ad-templates.get', { id: copyOf(firstJob, place, 'ad-template', src.ad) }), `${place}'s ad template`).category;
    const free = async (place: string) =>
      ok<{ items: Obj[] }>(await owner(place).call('payments.documents.templates.get', { id: copyOf(firstJob, place, 'document-template', src.document) }), `${place}'s document template`).items.map((l) => (l['unitAmount'] as Obj | undefined)?.['amountMicros']);
    const out: Record<string, unknown> = {};
    for (const place of ['Birch', 'Cedar']) {
      out[place] = { subject: await subject(place), snippet: await snippet(place), link: await link(place), article: await article(place), widget: await widget(place), ad: await ad(place), free: await free(place) };
    }
    const shared = { link: { url: `${src.linkUrl}-v2` }, article: '<p>Use the link in your confirmation, or call us.</p>', widget: 3, ad: 'Orthodontist', free: [25_000_000] };
    expect(out).toEqual({ Birch: { subject: 'Welcome to Birch', snippet: 'We open at 8am now.', ...shared }, Cedar: { subject: 'Welcome back to Acme', snippet: 'We open at 8am now.', ...shared } });
    const birchKept = (update.results.find((r) => r.subAccountId === sub('Birch'))?.kept ?? []).map((k) => k.kind);
    expect(birchKept, "Birch's update names the template it kept").toEqual(['email-template']);
  });

  it('the knowledge base keeps its id and the agent answering from it, and takes the new pair', async () => {
    const kbId = copyOf(firstJob, 'Birch', 'knowledge-base', src.knowledge);
    const kb = ok<{ sources: unknown[] }>(await owner('Birch').call('knowledge-bases.export', { id: kbId }), "Birch's knowledge base");
    const base = ok<{ usedBy: { id: string }[] }>(await owner('Birch').call('knowledge-bases.get', { id: kbId }), "Birch's knowledge base as listed");
    const a = ok<Obj>(await owner('Birch').call('live-ai-agents.get', { id: agent }), "Birch's agent");
    expect({
      pair: JSON.stringify(kb.sources).includes('Do you see children?'),
      usedBy: base.usedBy.map((u) => u.id),
      agentNamesIt: JSON.stringify(a).includes(kbId),
    }).toEqual({ pair: true, usedBy: [agent], agentNamesIt: true });
  });

  it('a custom object only gains fields: Cedar gains Colour, and Birch (replaced) gains it and keeps its own field', async () => {
    const fields = async (place: string) => ok<{ fields: { name: string }[] }>(await owner(place).call('custom-objects.get', { id: copyOf(firstJob, place, 'custom-object', src.object) }), `${place}'s object`).fields.map((f) => f.name).sort();
    expect({ Birch: await fields('Birch'), Cedar: await fields('Cedar') }).toEqual({ Birch: ['Birch notes', 'Colour', 'Make', 'Plate'], Cedar: ['Colour', 'Make', 'Plate'] });
  });

  it("each Calendar group keeps its id and its Sub-account's Calendar, and is off as Acme's is", async () => {
    for (const place of ['Birch', 'Cedar']) {
      const groups = ok<{ groups: { id: string; calendarIds: string[]; active: boolean }[] }>(await owner(place).call('calendars.groups.list', {}), `${place}'s groups`).groups;
      const group = groups.find((g) => g.id === copyOf(firstJob, place, 'calendar-group', src.group));
      expect({ calendarIds: group?.calendarIds, active: group?.active }, `${place}'s group`).toEqual({ calendarIds: [copyOf(firstJob, place, 'calendar', src.calendar)], active: false });
    }
  });

  it('still copies no customer data', async () => {
    for (const place of ['Birch', 'Cedar']) expect(await customerData(place), `${place}: customer data after the update`).toEqual(before[place]);
  });
});

interface ItemOut {
  id: string;
  version: number;
  locked: boolean;
  copies: { subAccountId: string; objectId: string; state: string }[];
}

interface SharedKind {
  kind: string;
  source: () => string;
  read: (place: string, id: string) => Promise<unknown>;
  next: (d: Obj, n: number) => Obj;
  value: (n: number) => unknown;
  edit: (id: string) => [string, Obj];
  edited: unknown;
}

const SHARED: SharedKind[] = [
  {
    kind: 'email-template',
    source: () => src.email,
    read: async (place, id) => ok<{ subject: string }>(await owner(place).call('email-templates.export', { id }), `${place}'s email template`).subject,
    next: (d, n) => ({ ...d, subject: `Shared subject v${n}` }),
    value: (n) => `Shared subject v${n}`,
    edit: (id) => ['email-templates.update', { id, subject: 'Our own subject' }],
    edited: 'Our own subject',
  },
  {
    kind: 'snippet',
    source: () => src.snippet,
    read: async (place, id) => ok<{ snippets: { id: string; body: string }[] }>(await owner(place).call('conversations.snippets.list', {}), `${place}'s snippets`).snippets.find((s) => s.id === id)?.body,
    next: (d, n) => ({ ...d, body: `Shared words v${n}` }),
    value: (n) => `Shared words v${n}`,
    edit: (id) => ['conversations.snippets.update', { id, body: 'Our own words' }],
    edited: 'Our own words',
  },
  {
    kind: 'document-template',
    source: () => src.document,
    read: async (place, id) => ok<{ items: Obj[] }>(await owner(place).call('payments.documents.templates.get', { id }), `${place}'s document template`).items.map((l) => l['description']),
    next: (d, n) => ({ ...d, items: [{ description: `Shared line v${n}`, quantity: 1, unitAmount: { amountMicros: 10_000_000, currency: 'USD' } }], payment: 'invoice-after' }),
    value: (n) => [`Shared line v${n}`],
    edit: (id) => ['payments.documents.templates.update', { id, items: [{ description: 'Our own line', quantity: 1, unitAmount: { amountMicros: 10_000_000, currency: 'USD' } }] }],
    edited: ['Our own line'],
  },
  {
    kind: 'help-article',
    source: () => src.article,
    read: async (place, id) => {
      const a = ok<{ body: string; status: string }>(await owner(place).call('help-articles.get', { id }), `${place}'s article`);
      return [a.body, a.status];
    },
    next: (d, n) => ({ ...d, body: `<p>Shared words v${n}</p>`, published: true }),
    value: (n) => [`<p>Shared words v${n}</p>`, 'published'],
    edit: (id) => ['help-articles.update', { id, body: '<p>Our own words</p>' }],
    edited: ['<p>Our own words</p>', 'published'],
  },
];

describe('(d) the four Shared-item kinds: link, push, a person overriding a following copy, a lock', () => {
  it('the kinds Snapshots alone copy are refused as Shared items', async () => {
    const out: Record<string, string> = {};
    for (const kind of ['ad-template', 'knowledge-base', 'review-widget', 'calendar-group', 'trigger-link', 'custom-object']) {
      const made = await owner().call('shared-items.create', { kind, name: `Not shared ${kind} ${stamp}`, definition: {} });
      out[kind] = made.ok ? 'ok' : `${made.error.code} ${(made.error.fields ?? []).map((f) => f.path).join(',')}`;
    }
    expect(Object.values(out).every((c) => c === 'invalid_input kind'), JSON.stringify(out)).toBe(true);
  });

  const items = new Map<string, ItemOut>();
  const definitions = new Map<string, Obj>();
  const objectIn = (item: ItemOut, place: string): string => {
    const copy = item.copies.find((c) => c.subAccountId === sub(place));
    if (!copy) throw new Error(`no copy in ${place}: ${JSON.stringify(item.copies)}`);
    return copy.objectId;
  };
  const itemNow = async (id: string): Promise<ItemOut> => ok<ItemOut>(await owner().call('shared-items.get', { id }), 'reading the item');

  beforeAll(async () => {
    for (const k of SHARED) {
      const from = ok<{ definition: Obj }>(await owner().call('shared-items.sources.get', { subAccountId: sub('Acme'), kind: k.kind, objectId: k.source() }), `Acme's ${k.kind} as a definition`);
      const v1 = k.next(from.definition, 1);
      definitions.set(k.kind, v1);
      const item = ok<ItemOut>(await owner().call('shared-items.create', { kind: k.kind, name: `Shared ${k.kind} ${stamp}`, definition: v1 }), `the ${k.kind} item`);
      const linked = ok<{ item: ItemOut }>(await owner().call('shared-items.link', { id: item.id, subAccountIds: [sub('Birch'), sub('Cedar')] }), `linking the ${k.kind} item`).item;
      items.set(k.kind, linked);
    }
  }, 10 * 60_000);

  for (const k of SHARED) {
    it(`${k.kind}: linking places a following copy in Birch and Cedar holding version 1`, async () => {
      const item = items.get(k.kind);
      if (!item) throw new Error('no item');
      const out: Record<string, unknown> = {};
      for (const place of ['Birch', 'Cedar']) out[place] = { state: item.copies.find((c) => c.subAccountId === sub(place))?.state, value: await k.read(place, objectIn(item, place)) };
      expect(out).toEqual({ Birch: { state: 'following', value: k.value(1) }, Cedar: { state: 'following', value: k.value(1) } });
    });

    it(`${k.kind}: a publish replaces both copies in place; Birch's Admin's edit then overrides Birch's copy, which the next publish leaves`, async () => {
      const item = items.get(k.kind);
      const v1 = definitions.get(k.kind);
      if (!item || !v1) throw new Error('no item');
      ok(await owner().call('shared-items.publish', { id: item.id, definition: k.next(v1, 2) }), 'publishing version 2');
      const afterPush = await itemNow(item.id);
      const ids = { Birch: objectIn(afterPush, 'Birch'), Cedar: objectIn(afterPush, 'Cedar') };
      expect(ids, 'the copies keep their ids').toEqual({ Birch: objectIn(item, 'Birch'), Cedar: objectIn(item, 'Cedar') });
      expect({ Birch: await k.read('Birch', ids.Birch), Cedar: await k.read('Cedar', ids.Cedar) }, 'both hold version 2').toEqual({ Birch: k.value(2), Cedar: k.value(2) });
      const [tool, input] = k.edit(ids.Birch);
      ok(await rest('Birch Admin', 'Birch').call(tool, input), "Birch's Admin edits its copy");
      const afterEdit = (await itemNow(item.id)).copies.find((c) => c.subAccountId === sub('Birch'))?.state;
      ok(await owner().call('shared-items.publish', { id: item.id, definition: k.next(v1, 3) }), 'publishing version 3');
      const after = await itemNow(item.id);
      expect({
        afterEdit,
        birchState: after.copies.find((c) => c.subAccountId === sub('Birch'))?.state,
        birch: await k.read('Birch', ids.Birch),
        cedar: await k.read('Cedar', ids.Cedar),
      }).toEqual({ afterEdit: 'overridden', birchState: 'overridden', birch: k.edited, cedar: k.value(3) });
    });

    it(`${k.kind}: a locked copy refuses its own Sub-account's edit and stays as pushed`, async () => {
      const item = items.get(k.kind);
      if (!item) throw new Error('no item');
      ok(await owner().call('shared-items.lock', { id: item.id, locked: true }), 'locking the item');
      const cedarId = objectIn(item, 'Cedar');
      const [tool, input] = k.edit(cedarId);
      const out = await rest('Cedar Admin', 'Cedar').call(tool, input);
      expect({ code: codeOf(out), value: await k.read('Cedar', cedarId) }, `Cedar's Admin editing a locked copy: ${why(out)}`).toEqual({ code: 'forbidden', value: k.value(3) });
    });
  }
});

describe('(e) leaving out an item a kept one uses', () => {
  it('skipping the email template the kept workflow uses is refused naming both, by the preview and the apply', async () => {
    const input = { id: snapId, subAccountIds: [sub('Acme')], skip: [{ kind: 'email-template', sourceId: src.email }] };
    for (const tool of ['snapshots.apply.preview', 'snapshots.apply']) {
      const out = await owner().call(tool, input);
      expect(codeOf(out), `${tool}: ${why(out)}`).toBe('invalid_input');
      const message = out.ok ? '' : out.error.message;
      expect(message, `${tool} names the workflow`).toContain(src.names['workflow'] ?? '');
      expect(message, `${tool} names the email template`).toContain(src.names['email'] ?? '');
    }
  });

  it('skipping the Calendar the kept Calendar group uses is refused naming both', async () => {
    const out = await owner().call('snapshots.apply', { id: snapId, subAccountIds: [sub('Acme')], skip: [{ kind: 'calendar', sourceId: src.calendar }] });
    expect(codeOf(out), why(out)).toBe('invalid_input');
    const message = out.ok ? '' : out.error.message;
    expect(message).toContain(src.names['group'] ?? '');
    expect(message).toContain(src.names['calendar'] ?? '');
  });

  it('skipping the trigger link or the document template the kept workflow uses is refused too', async () => {
    for (const [kind, sourceId, key] of [
      ['trigger-link', src.link, 'link'],
      ['document-template', src.document, 'document'],
    ] as const) {
      const out = await owner().call('snapshots.apply.preview', { id: snapId, subAccountIds: [sub('Acme')], skip: [{ kind, sourceId }] });
      expect(codeOf(out), `${kind}: ${why(out)}`).toBe('invalid_input');
      expect(out.ok ? '' : out.error.message, kind).toContain(src.names[key] ?? '');
    }
  });
});

describe('(f) a module switched off in the target', () => {
  let delta = '';
  let first: JobOut;

  beforeAll(async () => {
    delta = ok<{ id: string }>(await owner().call('clients.create', { name: `Delta Dental ${stamp}`, timeZone: 'UTC' }), 'a new Sub-account').id;
    ok(await owner().call('clients.features.set', { target: { subAccountId: delta }, features: { reputation: false } }), 'switching Reputation off in it');
    const started = ok<{ jobId: string }>(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [delta] }), 'applying with Reputation off');
    first = await jobNow(started.jobId);
  }, 10 * 60_000);

  it('the apply finishes, the review widget left out and the rest landed', () => {
    const result = first.results[0];
    const kinds = new Set((result?.copied ?? []).map((c) => c.kind));
    expect({ status: result?.status, widget: kinds.has('review-widget'), email: kinds.has('email-template'), snippet: kinds.has('snippet'), workflow: kinds.has('workflow') }, JSON.stringify(result)).toEqual({
      status: 'done',
      widget: false,
      email: true,
      snippet: true,
      workflow: true,
    });
  });

  it('regression: snapshots.history.get answers no warning for the review widget a switched-off module left out', () => {
    const result = first.results[0];
    expect((result?.warnings ?? []).some((w) => w.includes(src.names['widget'] ?? '')), `the job's warnings: ${JSON.stringify(result?.warnings)}`).toBe(true);
  });

  it('applying again once Reputation is on places the widget, and nothing twice', async () => {
    ok(await owner().call('clients.features.set', { target: { subAccountId: delta }, features: { reputation: true } }), 'switching Reputation on');
    const started = ok<{ jobId: string }>(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [delta] }), 'applying again');
    const again = await jobNow(started.jobId);
    expect((again.results[0]?.copied ?? []).map((c) => c.kind), JSON.stringify(again.results[0])).toEqual(['review-widget']);
  });
});

describe('(f) an item a workflow uses, left out by a module switched off in the target', () => {
  let snap = '';
  let template = '';
  let workflow = '';
  let first: JobOut;
  let again: JobOut;

  beforeAll(async () => {
    const acme = owner('Acme');
    template = ok<{ id: string }>(await acme.call('email-templates.create', { name: `Reminder email ${stamp}`, subject: 'See you soon', document: DOC }), 'the reminder template').id;
    workflow = ok<{ id: string }>(
      await acme.call('workflows.create', {
        name: `Reminder journey ${stamp}`,
        type: 'marketing',
        from: { format: 1, triggers: [], steps: [{ id: 'remind', kind: 'send', channel: 'email', emailTemplateId: template, next: null }], settings: {} },
      }),
      'the reminder workflow',
    ).id;
    snap = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Reminders ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'workflow', id: workflow }] }), 'the reminder Snapshot').id;
    ok(await owner().call('clients.features.set', { target: { subAccountId: sub('Cedar') }, features: { email: false } }), 'switching Email off in Cedar');
    first = await jobNow(ok<{ jobId: string }>(await owner().call('snapshots.apply', { id: snap, subAccountIds: [sub('Cedar')] }), 'applying with Email off').jobId);
    ok(await owner().call('clients.features.set', { target: { subAccountId: sub('Cedar') }, features: { email: true } }), 'switching Email on in Cedar');
    again = await jobNow(ok<{ jobId: string }>(await owner().call('snapshots.apply', { id: snap, subAccountIds: [sub('Cedar')] }), 'applying again').jobId);
  }, 10 * 60_000);

  it('the first apply places the workflow and leaves the template out; the second places the template', () => {
    const kinds = (job: JobOut) => (job.results[0]?.copied ?? []).map((c) => c.kind).sort();
    expect({ first: [first.results[0]?.status, kinds(first)], again: [again.results[0]?.status, kinds(again)] }, JSON.stringify({ first: first.results, again: again.results })).toEqual({
      first: ['done', ['workflow']],
      again: ['done', ['email-template']],
    });
  });

  it("regression: once a switched-off module's template is placed by applying again, Cedar's workflow still names Acme's template, not Cedar's copy", async () => {
    const wf = ok<{ draft: { steps: Obj[] } }>(await owner('Cedar').call('workflows.get', { id: copyOf(first, 'Cedar', 'workflow', workflow) }), "Cedar's reminder workflow");
    const step = wf.draft.steps.find((s) => s['id'] === 'remind') ?? {};
    expect({ names: step['emailTemplateId'], acmes: step['emailTemplateId'] === template }, "the step's template").toEqual({ names: copyOf(again, 'Cedar', 'email-template', template), acmes: false });
  });
});

describe("(g) another Account's Sub-account", () => {
  it('Harbor applying, previewing, capturing or linking into Kestrel is not found', async () => {
    const kestrel = sub('Kestrel');
    const item = ok<ItemOut>(await owner().call('shared-items.create', { kind: 'snippet', name: `Cross ${stamp}`, definition: { body: 'Hello.', subject: null, folder: null } }), 'an item');
    const theirs = ok<{ id: string }>(await rest(KESTREL, 'Kestrel').call('conversations.snippets.create', { name: `Kestrel hours ${stamp}`, body: 'We open at 7.' }), "Kestrel's own snippet");
    const out = {
      apply: codeOf(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [kestrel] })),
      preview: codeOf(await owner().call('snapshots.apply.preview', { id: snapId, subAccountIds: [kestrel] })),
      capture: codeOf(await owner().call('snapshots.create', { name: `Theirs ${stamp}`, fromSubAccountId: kestrel, items: [{ kind: 'snippet', all: true }] })),
      link: codeOf(await owner().call('shared-items.link', { id: item.id, subAccountIds: [kestrel] })),
      source: codeOf(await owner().call('shared-items.sources.get', { subAccountId: kestrel, kind: 'snippet', objectId: theirs.id })),
    };
    expect(out).toEqual({ apply: 'not_found', preview: 'not_found', capture: 'not_found', link: 'not_found', source: 'not_found' });
  });

  it("Kestrel reading, applying or copying into Harbor's things is not found, and Acme's ad template and knowledge base stay", async () => {
    const k = rest(KESTREL, null);
    const inK = rest(KESTREL, 'Kestrel');
    const adBefore = ok<Obj>(await owner('Acme').call('ad-templates.get', { id: src.ad }), "Acme's ad template");
    const kbBefore = ok<Obj>(await owner('Acme').call('knowledge-bases.export', { id: src.knowledge }), "Acme's knowledge base");
    const tree = { campaign: { objective: 'leads', budget: null, budgetAt: 'campaign', shareBudget: false, specialAdCategories: [] }, adSets: [] };
    const out = {
      get: codeOf(await k.call('snapshots.get', { id: snapId })),
      apply: codeOf(await k.call('snapshots.apply', { id: snapId, subAccountIds: [sub('Kestrel')] })),
      ad: codeOf(await inK.call('ad-templates.copy', { name: 'Taken', network: 'fake-ads', objective: 'leads', definition: tree, into: src.ad })),
      kb: codeOf(await inK.call('knowledge-bases.copy', { name: 'Taken', definition: { sources: [], tables: [] }, into: src.knowledge })),
    };
    expect(out).toEqual({ get: 'not_found', apply: 'not_found', ad: 'not_found', kb: 'not_found' });
    expect(ok<Obj>(await owner('Acme').call('ad-templates.get', { id: src.ad }), "Acme's ad template after")).toEqual(adBefore);
    expect(ok<Obj>(await owner('Acme').call('knowledge-bases.export', { id: src.knowledge }), "Acme's knowledge base after")).toEqual(kbBefore);
  });
});

describe('(h) `into` by a Role that may create but neither edit nor delete', () => {
  let birchAd = '';
  let birchKb = '';
  const lee = (): Driver => rest('Lee', 'Birch');
  const EMPTY_TREE = { campaign: { objective: 'leads', budget: null, budgetAt: 'campaign', shareBudget: false, specialAdCategories: [] }, adSets: [] };

  beforeAll(async () => {
    const role = ok<{ id: string }>(await owner().call('roles.create', { name: `Template maker ${stamp}`, rights: { marketing: ['view', 'create'], ai: ['view', 'create'] } }), 'the Role');
    ok(await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { roleId: role.id } }), 'Lee on it');
    birchAd = copyOf(firstJob, 'Birch', 'ad-template', src.ad);
    birchKb = copyOf(firstJob, 'Birch', 'knowledge-base', src.knowledge);
  });
  afterAll(async () => {
    await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { builtIn: 'user' } });
  });

  it('the Role is refused the module tools that change or remove, and may make a new copy', async () => {
    const out = {
      adUpdate: codeOf(await lee().call('ad-templates.update', { id: birchAd, name: 'Renamed by Lee' })),
      kbRemove: codeOf(await lee().call('knowledge-bases.sources.remove', { id: birchKb, sourceIds: [newId()] })),
      kbDelete: codeOf(await lee().call('knowledge-bases.delete', { id: birchKb })),
      adNew: codeOf(await lee().call('ad-templates.copy', { name: `Lee's own ${stamp}`, network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE })),
      kbNew: codeOf(await lee().call('knowledge-bases.copy', { name: `Lee's own ${stamp}`, definition: { sources: [{ kind: 'qa', question: 'Hours?', answer: '9 to 5.' }], tables: [] } })),
    };
    expect(out).toEqual({ adUpdate: 'forbidden', kbRemove: 'forbidden', kbDelete: 'forbidden', adNew: 'ok', kbNew: 'ok' });
  });

  it('regression: ad-templates.copy with into lets a Role without edit in Marketing rename an existing ad template and empty its tree', async () => {
    const was = ok<Obj>(await owner('Birch').call('ad-templates.get', { id: birchAd }), "Birch's ad template");
    const out = await lee().call('ad-templates.copy', { name: 'Renamed by Lee', network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE, into: birchAd });
    const now = ok<Obj>(await owner('Birch').call('ad-templates.get', { id: birchAd }), "Birch's ad template after");
    expect({ code: codeOf(out), same: JSON.stringify(now) === JSON.stringify(was) }, why(out)).toEqual({ code: 'forbidden', same: true });
  });

  it('regression: knowledge-bases.copy with into lets a Role without manage-settings or delete in AI take every source out of an existing knowledge base', async () => {
    const was = ok<{ sources: unknown[] }>(await owner('Birch').call('knowledge-bases.export', { id: birchKb }), "Birch's knowledge base");
    const out = await lee().call('knowledge-bases.copy', { name: 'Emptied by Lee', definition: { sources: [], tables: [] }, into: birchKb });
    const now = ok<{ sources: unknown[] }>(await owner('Birch').call('knowledge-bases.export', { id: birchKb }), "Birch's knowledge base after");
    expect({ code: codeOf(out), sources: now.sources.length }, why(out)).toEqual({ code: 'forbidden', sources: was.sources.length });
  });
});
