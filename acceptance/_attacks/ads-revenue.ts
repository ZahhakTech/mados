// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { A, ADS, CLOSED_ADS, adAccount, fakeAds, leadAd } from '../marketing/ads-support.ts';
import { adsOfAccount, day, nyDate } from '../marketing/ad-levels-support.ts';
import { NEW_YORK, S, addressOf, contactOf, submit, visitorFrom } from '../_support/sites.ts';
import { ADMIN, OWNER, done, entries, poll, rest, userId, withRole, type RoleSpec } from '../_support/steps.ts';
import { acmeWithForm } from '../sites/tracking-support.ts';

const SAM = 'Sam';
const KIM = 'Kim';
const U = 1_000_000;
const EVER = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };

export const SALES_METRICS = ['ads.won-revenue', 'ads.won-sales', 'ads.payments', 'ads.payment-sales', 'ads.revenue', 'ads.sales', 'ads.revenue-after-spend', 'ads.roi', 'ads.cost-per-sale'] as const;
type SalesMetric = (typeof SALES_METRICS)[number];

interface Fig {
  value: number | null;
  currency: string | null;
  byCurrency: { amountMicros: number; currency: string }[];
}
interface Res {
  total: Fig;
  rows: (Fig & { key: Record<string, string | null> })[];
}

let made = 0;
const tagOf = () => `${randomUUID().slice(0, 6)}${++made}`;

function ask(h: Harness, metric: string, opts: { by?: string[]; campaign?: string; who?: string } = {}): Promise<Outcome> {
  return rest(h, opts.who ?? SAM).call('metrics.query', {
    metric,
    period: EVER,
    timeZone: 'UTC',
    ...(opts.by ? { breakdowns: opts.by } : {}),
    ...(opts.campaign ? { filter: { field: 'adCampaignId', op: 'is', value: opts.campaign } } : {}),
  });
}

async function read(h: Harness, expect: Expect, metric: string, opts: { by?: string[]; campaign?: string; who?: string } = {}): Promise<Res> {
  return expect.done<Res>(await ask(h, metric, opts), `${opts.who ?? SAM} reading ${metric} ${JSON.stringify(opts)}`);
}

async function byCampaign(h: Harness, expect: Expect, metric: string, ids: Readonly<Record<string, string>>, who = SAM): Promise<Record<string, number | null>> {
  const r = await read(h, expect, metric, { by: ['adCampaignId'], who });
  return Object.fromEntries(Object.entries(ids).map(([label, id]) => [label, r.rows.find((x) => x.key['adCampaignId'] === id)?.value ?? null]));
}

async function figuresOf(h: Harness, expect: Expect, campaignId: string, who = SAM): Promise<Record<SalesMetric, number | null>> {
  const out: Partial<Record<SalesMetric, number | null>> = {};
  for (const m of SALES_METRICS) out[m] = (await read(h, expect, m, { campaign: campaignId, who })).total.value;
  return out as Record<SalesMetric, number | null>;
}

async function total(h: Harness, expect: Expect, metric: string, who = SAM): Promise<number> {
  return (await read(h, expect, metric, { who })).total.value ?? 0;
}

interface Camp {
  id: string;
  adId: string;
  name: string;
  network: string;
  accountId: string;
  accountRef: string;
  adRef: string;
  campaignRef: string;
}

async function campaign(h: Harness, expect: Expect, name: string, spend: number, opts: { network?: string; currency?: string; on?: { account: { id: string }; ref: string } } = {}): Promise<Camp> {
  const network = opts.network ?? ADS;
  const acct = opts.on ?? (await adAccount(h, expect, { network, ...(opts.currency ? { currency: opts.currency } : {}) }));
  const adRef = fakeAds(h, network).makeAd(acct.ref, { name });
  if (spend > 0) fakeAds(h, network).setDays(acct.ref, adRef, [day(nyDate(h), { spend, impressions: 1_000, clicks: 40 })]);
  await done(expect, rest(h, SAM), A.AdSync, { adAccountId: acct.account.id }, `reading ${name} in`);
  const ad = (await adsOfAccount(h, expect, acct.account.id)).find((a) => a.name === name);
  const campaignRef = fakeAds(h, network).campaigns(acct.ref).find((c) => c.name === name)?.ref;
  if (!ad?.adCampaignId || !campaignRef) throw new Error(`${name} was not read in with an Ad campaign (${JSON.stringify(ad)})`);
  return { id: ad.adCampaignId, adId: ad.id, name, network, accountId: acct.account.id, accountRef: acct.ref, adRef, campaignRef };
}

async function spends(h: Harness, expect: Expect, c: Camp, spend: number): Promise<void> {
  fakeAds(h, c.network).setDays(c.accountRef, c.adRef, [day(nyDate(h), { spend, impressions: 1_000, clicks: 40 })]);
  await done(expect, rest(h, SAM), A.AdSync, { adAccountId: c.accountId }, `reading ${c.name}'s spend in`);
}

interface Pipe {
  id: string;
  stageId: string;
}

async function pipelineOf(h: Harness, expect: Expect): Promise<Pipe> {
  const p = expect.done<{ id: string; stages: { id: string }[] }>(await rest(h, OWNER).call('pipelines.create', { name: `Boiler sales ${tagOf()}`, stages: [{ name: 'New' }, { name: 'Quoted' }] }), 'making a pipeline');
  const stageId = p.stages[0]?.id;
  if (!stageId) throw new Error('the pipeline has no stage');
  return { id: p.id, stageId };
}

async function person(h: Harness, expect: Expect, first: string, extra: Record<string, unknown> = {}): Promise<string> {
  return expect.done<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: first, email: `${first.toLowerCase()}.${tagOf()}@baysidedental.example`, ...extra }), `adding ${first}`).id;
}

async function setStatus(h: Harness, expect: Expect, id: string, status: 'won' | 'lost' | 'open'): Promise<void> {
  expect.done(await rest(h, ADMIN).call('opportunities.status.set', { id, status }), `marking the Opportunity ${status}`);
}

async function deal(h: Harness, expect: Expect, pipe: Pipe, contactId: string, units: number, extra: { status?: 'won' | 'lost' | 'open'; source?: string; ownerId?: string } = {}): Promise<string> {
  const { status = 'won', ...given } = extra;
  const o = expect.done<{ id: string }>(
    await rest(h, ADMIN).call('opportunities.create', { name: `Boiler install ${tagOf()}`, pipelineId: pipe.id, stageId: pipe.stageId, contactId, value: { amountMicros: units * U }, ...given }),
    `adding an Opportunity of ${units}`,
  );
  if (status !== 'open') await setStatus(h, expect, o.id, status);
  return o.id;
}

async function invoice(h: Harness, expect: Expect, contactId: string, units: number, opportunityId?: string, currency = 'USD'): Promise<string> {
  return expect.done<{ id: string }>(
    await rest(h, ADMIN).call('payments.invoices.create', { contactId, lines: [{ description: 'Boiler service', unitAmount: { amountMicros: units * U, currency }, quantity: 1 }], ...(opportunityId ? { opportunityId } : {}) }),
    'drafting an invoice',
  ).id;
}

async function pay(h: Harness, expect: Expect, invoiceId: string, units: number, currency = 'USD'): Promise<string> {
  return expect.done<{ payment: { id: string } }>(await rest(h, ADMIN).call('payments.invoices.record-payment', { id: invoiceId, amount: { amountMicros: units * U, currency }, method: 'cash' }), `recording ${units} paid`).payment.id;
}

async function paid(h: Harness, expect: Expect, contactId: string, units: number, opportunityId?: string): Promise<{ invoiceId: string; paymentId: string }> {
  const invoiceId = await invoice(h, expect, contactId, units, opportunityId);
  return { invoiceId, paymentId: await pay(h, expect, invoiceId, units) };
}

async function fromForm(h: Harness, expect: Expect, site: Awaited<ReturnType<typeof acmeWithForm>>, query: string, email: string): Promise<string> {
  const d = visitorFrom(h, { ...NEW_YORK, address: `72.229.30.${(++made % 250) + 1}` }).driver;
  const url = `${addressOf(site.site)}?${query}`;
  const viewed = expect.done<{ visitorToken: string | null }>(await d.call(S.VisitRecord.name, { url }), `a view of ${url}`);
  const out = expect.done<{ submissionId: string | null }>(
    await submit(d, site.quote.id, { email, name: 'A visitor' }, { pageUrl: url, ...(viewed.visitorToken === null ? {} : { deviceToken: viewed.visitorToken }) }),
    `${email} submitting the form`,
  );
  const id = await contactOf(h, expect, out.submissionId);
  if (id === null) throw new Error(`${email}'s submission made no Contact`);
  return id;
}

async function setSource(h: Harness, expect: Expect, contactId: string, source: string): Promise<void> {
  expect.done(await rest(h, ADMIN).call('contacts.update', { id: contactId, source }), `setting the Contact's source to ${source}`);
}

async function raise(h: Harness, expect: Expect, type: string, data: Record<string, unknown>): Promise<void> {
  expect.done(await rest(h, OWNER).call('fxr.raise', { type, data }), `raising ${type}`);
}

const money = (units: number) => units * U;

const checks: AttackChecks = {
  'each sale counts for the ad it came from, in order': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const spring = await campaign(h, expect, `Spring boilers ${t}`, 100);
    const autumn = await campaign(h, expect, `Autumn boilers ${t}`, 50);
    const lead = await leadAd(h, expect);
    const leadCampaign = lead.ad.adCampaignId;
    if (!leadCampaign) throw new Error('the lead form ad has no Ad campaign');
    const before = { won: await total(h, expect, 'ads.won-revenue'), sales: await total(h, expect, 'ads.won-sales') };

    const email = `nia.${t}@baysidedental.example`;
    fakeAds(h).answer(lead.ref, lead.adRef, { full_name: 'Nia Fairweather', email, phone_number: `+1202555${String(Date.now()).slice(-4)}` });
    await done(expect, rest(h, ADMIN), A.LeadSync, { adAccountId: lead.accountId }, 'reading the lead form in');
    const nia = await poll(
      async () => expect.done<{ contacts: { id: string }[] }>(await rest(h, ADMIN).call('contacts.list', { filter: { field: 'email', op: 'is', value: email }, limit: 5 }), 'finding Nia').contacts[0]?.id ?? null,
      'the lead form to make Nia',
      30_000,
    );
    await setSource(h, expect, nia, autumn.name);
    await deal(h, expect, pipe, nia, 1_000);

    const cy = await person(h, expect, 'Cy', { source: spring.name });
    await deal(h, expect, pipe, cy, 200, { source: autumn.name });
    const bo = await person(h, expect, 'Bo', { source: `  ${spring.name.toUpperCase()} ` });
    await deal(h, expect, pipe, bo, 300);
    const site = await acmeWithForm(h, expect);
    const di = await fromForm(h, expect, site, `utm_source=newsletter&utm_campaign=${encodeURIComponent(` ${autumn.name.toLowerCase()}`)}`, `di.${t}@baysidedental.example`);
    await setSource(h, expect, di, 'Newsletter');
    await deal(h, expect, pipe, di, 150);
    const ed = await fromForm(h, expect, site, `utm_source=newsletter&utm_campaign=${encodeURIComponent(autumn.name)}`, `ed.${t}@baysidedental.example`);
    await setSource(h, expect, ed, spring.name);
    await deal(h, expect, pipe, ed, 40);
    const fay = await person(h, expect, 'Fay', { source: 'Referral' });
    await deal(h, expect, pipe, fay, 999);

    const ids = { lead: leadCampaign, spring: spring.id, autumn: autumn.id };
    expect.equal(await byCampaign(h, expect, 'ads.won-revenue', ids), { lead: money(1_000), spring: money(340), autumn: money(350) }, 'won revenue by Ad campaign: Nia for her lead form, Cy for his deal’s source, Bo and Ed for their own, Di for her form’s campaign');
    expect.equal(await byCampaign(h, expect, 'ads.won-sales', ids), { lead: 1, spring: 2, autumn: 2 }, 'won Opportunities by Ad campaign');
    expect.equal(
      { won: (await total(h, expect, 'ads.won-revenue')) - before.won, sales: (await total(h, expect, 'ads.won-sales')) - before.sales },
      { won: money(1_690), sales: 5 },
      'Acme’s won revenue from ads moves by those five alone, never by Fay’s referral',
    );
  },

  'a click the network names counts for its ad over the campaign it came with': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const clicked = await campaign(h, expect, `Boiler repair ${t}`, 30);
    const named = await campaign(h, expect, `Boiler cover ${t}`, 30);
    const site = await acmeWithForm(h, expect);
    const clickId = fakeAds(h).click(clicked.accountRef, clicked.adRef);
    const gus = await fromForm(h, expect, site, `gclid=${clickId}&utm_source=google&utm_campaign=${encodeURIComponent(named.name)}`, `gus.${t}@baysidedental.example`);
    await deal(h, expect, pipe, gus, 70);
    await poll(
      async () => {
        await done(expect, rest(h, SAM), A.AdSync, { adAccountId: clicked.accountId }, 'reading the clicks in');
        const r = await byCampaign(h, expect, 'ads.won-revenue', { clicked: clicked.id });
        return r['clicked'] === null ? null : true;
      },
      'the click to be named',
      60_000,
    ).catch(() => undefined);
    expect.equal(await byCampaign(h, expect, 'ads.won-revenue', { clicked: clicked.id, named: named.id }), { clicked: money(70), named: null }, 'Gus’s sale counts for the ad he clicked, not the campaign his address named');
  },

  'a name two Ad campaigns share counts for neither': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const meta = await campaign(h, expect, `Free boiler check ${t}`, 40);
    const google = await campaign(h, expect, `free boiler check ${t}`, 60, { network: CLOSED_ADS });
    const first = await campaign(h, expect, `Spring twins ${t}`, 10);
    const second = await campaign(h, expect, `Spring twins ${t}`, 10);
    const winter = await campaign(h, expect, `Winter ${t}`, 10);
    const before = await total(h, expect, 'ads.revenue');

    const hal = await person(h, expect, 'Hal', { source: `Free Boiler Check ${t}` });
    await deal(h, expect, pipe, hal, 500);
    const ivy = await person(h, expect, 'Ivy', { source: `Spring twins ${t}` });
    await deal(h, expect, pipe, ivy, 250);
    await paid(h, expect, ivy, 80);
    const jo = await person(h, expect, 'Jo', { source: winter.campaignRef });
    await deal(h, expect, pipe, jo, 120);

    const ids = { meta: meta.id, google: google.id, first: first.id, second: second.id, winter: winter.id };
    expect.equal(await byCampaign(h, expect, 'ads.revenue', ids), { meta: null, google: null, first: null, second: null, winter: money(120) }, 'revenue by Ad campaign: none for a shared name, Jo’s for the one his source names by its id');
    expect.equal(await byCampaign(h, expect, 'ads.sales', ids), { meta: null, google: null, first: null, second: null, winter: 1 }, 'sales by Ad campaign');
    expect.equal((await total(h, expect, 'ads.revenue')) - before, money(120), 'Acme’s revenue from ads moves by Jo’s alone');
  },

  'a name shared with an Ad campaign that has not spent yet counts for neither': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const spent = await campaign(h, expect, `Solo offer ${t}`, 30);
    const fresh = await campaign(h, expect, `Solo offer ${t}`, 0);
    const kay = await person(h, expect, 'Kay', { source: `Solo offer ${t}` });
    await deal(h, expect, pipe, kay, 90);
    expect.equal(await byCampaign(h, expect, 'ads.won-revenue', { spent: spent.id, fresh: fresh.id }), { spent: null, fresh: null }, 'Kay’s sale names two Ad campaigns, so it counts for neither');
  },

  'a renamed Ad campaign is named by its new name once the rename is read in': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Old name ${t}`, 25);
    fakeAds(h, c.network).changeLevel(c.accountRef, 'campaign', c.campaignRef, { name: `New name ${t}` });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: c.accountId }, 'reading the rename in');
    const renamed = expect.done<{ name: string }>(await rest(h, SAM).call('ad-campaigns.get', { id: c.id }), 'reading the Ad campaign');
    expect.equal(renamed.name, `New name ${t}`, 'the Ad campaign is read in under its new name');
    await deal(h, expect, pipe, await person(h, expect, 'Max', { source: `New name ${t}` }), 60);
    expect.equal(await byCampaign(h, expect, 'ads.won-revenue', { c: c.id }), { c: money(60) }, 'Max’s sale, naming its new name, counts for it');
  },

  'a renamed Ad campaign that spends again is named by its new name': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Before ${t}`, 25);
    fakeAds(h, c.network).changeLevel(c.accountRef, 'campaign', c.campaignRef, { name: `After ${t}` });
    await spends(h, expect, c, 35);
    await deal(h, expect, pipe, await person(h, expect, 'Ola', { source: `after ${t}` }), 60);
    expect.equal(await byCampaign(h, expect, 'ads.won-revenue', { c: c.id }), { c: money(60) }, 'a sale under its new name counts for it');
    expect.equal((await read(h, expect, 'ads.spend', { campaign: c.id })).total.value, money(35), 'its spend is today’s as read in last');
  },

  'a payment on an Opportunity’s invoice counts once, in its value once it is won': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Heat pumps ${t}`, 100);
    const figures = () => figuresOf(h, expect, c.id);
    const pia = await person(h, expect, 'Pia', { source: c.name });
    const open = await deal(h, expect, pipe, pia, 1_000, { status: 'open' });
    const first = await invoice(h, expect, pia, 300, open);
    await pay(h, expect, first, 300);
    let f = await figures();
    expect.equal([f['ads.won-revenue'], f['ads.payments'], f['ads.revenue'], f['ads.sales']], [0, money(300), money(300), 1], 'open: its invoice’s payment counts');
    await setStatus(h, expect, open, 'won');
    f = await figures();
    expect.equal([f['ads.won-revenue'], f['ads.payments'], f['ads.revenue'], f['ads.sales']], [money(1_000), 0, money(1_000), 1], 'won: its value counts, and the payment on its invoice inside it');

    const quinn = await person(h, expect, 'Quinn', { source: c.name });
    const lost = await deal(h, expect, pipe, quinn, 700, { status: 'lost' });
    await paid(h, expect, quinn, 200, lost);
    const rae = await person(h, expect, 'Rae', { source: c.name });
    const won = await deal(h, expect, pipe, rae, 500);
    const parts = await invoice(h, expect, rae, 250, won);
    await pay(h, expect, parts, 100);
    await pay(h, expect, parts, 150);
    await paid(h, expect, rae, 80);
    f = await figures();
    expect.equal(
      [f['ads.won-revenue'], f['ads.payments'], f['ads.revenue'], f['ads.won-sales'], f['ads.payment-sales'], f['ads.sales']],
      [money(1_500), money(280), money(1_780), 2, 2, 4],
      'a lost one’s invoice paid counts as paid, a won one’s two part payments inside its value, an invoice for no Opportunity as paid',
    );
    await setStatus(h, expect, open, 'open');
    f = await figures();
    expect.equal([f['ads.won-revenue'], f['ads.payments'], f['ads.revenue'], f['ads.sales']], [money(500), money(580), money(1_080), 4], 'reopened: its value leaves and its invoice’s payment counts again');
    expect.equal([f['ads.revenue-after-spend'], f['ads.roi'], f['ads.cost-per-sale']], [money(980), 9.8, money(25)], 'after spend, ROI and cost per sale from those');
    const byRow = await read(h, expect, 'ads.revenue', { by: ['adCampaignId'], campaign: c.id });
    expect.equal(byRow.rows.map((r) => [r.key['adCampaignId'], r.value]), [[c.id, money(1_080)]], 'its row holds what its total does');
  },

  'a payment recorded before opportunityId was carried counts once beside its won Opportunity': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Radiators ${t}`, 50);
    const sid = await person(h, expect, 'Sid', { source: c.name });
    const won = await deal(h, expect, pipe, sid, 400);
    const { paymentId } = await paid(h, expect, sid, 400, won);
    expect.equal((await figuresOf(h, expect, c.id))['ads.revenue'], money(400), 'paid now, it counts inside the won value');
    const payment = expect.done<{ createdAt?: string; paidAt?: string }>(await rest(h, ADMIN).call('payments.payments.get', { id: paymentId }), 'reading the payment');
    await raise(h, expect, 'payments.payment.succeeded', { paymentId, contactId: sid, amountMicros: money(400), currency: 'USD', paidAt: payment.paidAt ?? payment.createdAt ?? new Date(h.clock.now()).toISOString() });
    const f = await figuresOf(h, expect, c.id);
    expect.equal([f['ads.won-revenue'], f['ads.payments'], f['ads.revenue'], f['ads.sales']], [money(400), 0, money(400), 1], 'its event as raised before this change: 400 once, one sale');
  },

  'a paid invoice cannot be pointed at another Opportunity': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Boiler swap ${t}`, 50);
    const tia = await person(h, expect, 'Tia', { source: c.name });
    const won = await deal(h, expect, pipe, tia, 600);
    const other = await deal(h, expect, pipe, await person(h, expect, 'Uma', { source: c.name }), 900);
    const inv = await invoice(h, expect, tia, 100, won);
    expect.done(await rest(h, ADMIN).call('payments.invoices.update', { id: inv, opportunityId: null }), 'taking the draft off the won Opportunity');
    const logged = await entries(h, inv);
    const taken = logged.filter((e) => e.action === 'payments.invoices.update').at(-1);
    expect.ok(taken !== undefined, `the change is in the invoice's Activity log (${JSON.stringify(logged.map((e) => e.action))})`);
    await pay(h, expect, inv, 100);
    const was = await figuresOf(h, expect, c.id);
    expect.equal([was['ads.won-revenue'], was['ads.payments'], was['ads.revenue']], [money(1_500), money(100), money(1_600)], 'paid on no Opportunity: it counts as paid');
    const repoint = await rest(h, ADMIN).call('payments.invoices.update', { id: inv, opportunityId: other });
    expect.refused(repoint, 'invalid_input', 'the paid invoice cannot be pointed at another Opportunity');
    const undone = await rest(h, ADMIN).call('activity-log.undo', { entryId: taken?.id ?? '' });
    const now = await figuresOf(h, expect, c.id);
    const on = expect.done<{ invoice: { opportunityId: string | null } }>(await rest(h, ADMIN).call('payments.invoices.pdf', { id: inv }), 'reading the invoice').invoice.opportunityId;
    expect.equal(
      { undone: undone.ok, on, revenue: now['ads.revenue'] },
      undone.ok ? { undone: true, on: won, revenue: money(1_500) } : { undone: false, on: null, revenue: money(1_600) },
      `undoing the change after the payment (${undone.ok ? 'undone' : `${undone.error.code}: ${undone.error.message}`})`,
    );
    return { undo: undone.ok ? 'undone' : `${undone.error.code}: ${undone.error.message}` };
  },

  'a refund adds no sale and leaves the payment as collected': async ({ h, expect }) => {
    const t = tagOf();
    const c = await campaign(h, expect, `Boiler service plan ${t}`, 20);
    const vic = await person(h, expect, 'Vic', { source: c.name });
    const { paymentId } = await paid(h, expect, vic, 120);
    const before = await figuresOf(h, expect, c.id);
    expect.done(await rest(h, OWNER).call('payments.refunds.create', { paymentId, amount: { amountMicros: money(50), currency: 'USD' }, reason: 'Part of the visit was not needed' }), 'refunding 50 of it');
    const after = await figuresOf(h, expect, c.id);
    expect.equal([before['ads.payments'], before['ads.payment-sales']], [money(120), 1], 'paid: 120 and one sale');
    expect.equal([after['ads.payments'], after['ads.payment-sales'], after['ads.sales']], [money(120), 1, 1], 'refunded in part: no sale more or less, the payment as collected');
  },

  'ROI across two currencies is no figure': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Euro boilers ${t}`, 100, { currency: 'EUR' });
    await deal(h, expect, pipe, await person(h, expect, 'Wes', { source: c.name }), 500);
    await deal(h, expect, pipe, await person(h, expect, 'Xia', { source: c.name }), 300);
    const f = await figuresOf(h, expect, c.id);
    expect.equal([f['ads.revenue'], f['ads.sales'], f['ads.revenue-after-spend'], f['ads.roi']], [money(800), 2, null, null], 'revenue in USD and 2 sales; after spend and ROI none, its spend being in EUR');
    expect.equal(f['ads.cost-per-sale'], money(50), 'cost per sale is its spend over its sales, in its spend’s currency');
    const costCurrency = (await read(h, expect, 'ads.cost-per-sale', { campaign: c.id })).total.currency;
    expect.equal(costCurrency, 'EUR', 'cost per sale is in euros');
    const roiRow = (await read(h, expect, 'ads.roi', { by: ['adCampaignId'], campaign: c.id })).rows.find((r) => r.key['adCampaignId'] === c.id);
    expect.equal(roiRow?.value ?? null, null, 'and its ROI row has no value');
  },

  'a Role reads only the ads figures it may': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Roles boilers ${t}`, 100);
    const sam = userId(h, SAM);
    const kim = userId(h, KIM);
    const mine = await person(h, expect, 'Yan', { source: c.name, ownerId: sam });
    const theirs = await person(h, expect, 'Zed', { source: c.name, ownerId: kim });
    await deal(h, expect, pipe, mine, 7_331, { ownerId: sam });
    await deal(h, expect, pipe, theirs, 4_219, { ownerId: kim });
    await paid(h, expect, mine, 613);
    await paid(h, expect, theirs, 389);
    const full = await figuresOf(h, expect, c.id, OWNER);
    expect.equal([full['ads.won-revenue'], full['ads.payments'], full['ads.revenue'], full['ads.sales']], [money(11_550), money(1_002), money(12_552), 4], 'the Owner reads every figure');

    const base = { contacts: ['view'], reporting: ['view'], marketing: ['view'], opportunities: ['view'], payments: ['view'], settings: ['view'] } as const;
    const without = (module: keyof typeof base): RoleSpec => ({ rights: Object.fromEntries(Object.entries(base).filter(([m]) => m !== module)) });
    const won = ['ads.won-revenue', 'ads.won-sales'];
    const pays = ['ads.payments', 'ads.payment-sales'];
    const formulas = ['ads.revenue', 'ads.sales', 'ads.revenue-after-spend', 'ads.roi', 'ads.cost-per-sale'];
    const cases: { label: string; spec: RoleSpec; refused: string[]; sees: Partial<Record<SalesMetric, number | null>> }[] = [
      { label: 'no Opportunities', spec: without('opportunities'), refused: [...won, ...formulas], sees: { 'ads.payments': money(1_002), 'ads.payment-sales': 2 } },
      { label: 'no Payments', spec: without('payments'), refused: [...pays, ...formulas], sees: { 'ads.won-revenue': money(11_550), 'ads.won-sales': 2 } },
      { label: 'no Marketing', spec: without('marketing'), refused: [...SALES_METRICS], sees: {} },
      { label: 'the value hidden', spec: { rights: base, hiddenFields: ['value'] }, refused: ['ads.won-revenue', 'ads.revenue', 'ads.revenue-after-spend', 'ads.roi'], sees: { 'ads.won-sales': 2, 'ads.payments': money(1_002), 'ads.sales': 4, 'ads.cost-per-sale': money(25) } },
      {
        label: 'assigned to me only',
        spec: { rights: base, onlyAssigned: true },
        refused: [],
        sees: { 'ads.won-revenue': money(7_331), 'ads.won-sales': 1, 'ads.payments': money(613), 'ads.payment-sales': 1, 'ads.revenue': money(7_944), 'ads.sales': 2 },
      },
    ];
    const secrets = [11_550, 7_331, 4_219, 1_002, 613, 389, 12_552, 7_944].map((n) => String(money(n)));
    const seen: Record<string, unknown> = {};
    const wanted: Record<string, unknown> = {};
    for (const k of cases) {
      await withRole(h, SAM, k.spec, async () => {
        for (const m of SALES_METRICS) {
          const plain = await ask(h, m, { campaign: c.id });
          const rows = await ask(h, m, { by: ['adCampaignId'], campaign: c.id });
          const key = `${k.label}: ${m}`;
          if (k.refused.includes(m)) {
            seen[key] = [plain.ok ? 'answered' : plain.error.code, rows.ok ? 'answered' : rows.error.code];
            wanted[key] = ['forbidden', 'forbidden'];
          } else if (m in k.sees) {
            const total_ = plain.ok ? (plain.data as Res).total.value : plain.error.code;
            const row = rows.ok ? ((rows.data as Res).rows.find((r) => r.key['adCampaignId'] === c.id)?.value ?? null) : rows.error.code;
            seen[key] = [total_, row];
            wanted[key] = [k.sees[m as SalesMetric] ?? null, k.sees[m as SalesMetric] ?? null];
          }
        }
        for (const m of k.refused) {
          const behind = await rest(h, SAM).call('metrics.records', { metric: m, period: EVER, filter: { field: 'adCampaignId', op: 'is', value: c.id } });
          const count = behind.ok ? (behind.data as { count: number }).count : 0;
          seen[`${k.label}: records of ${m}`] = count === 0 ? 'none listed' : `${count} listed`;
          wanted[`${k.label}: records of ${m}`] = 'none listed';
        }
        if (k.refused.length > 0) {
          const made = await rest(h, OWNER).call('reports.create', {
            name: `Ads figures ${k.label} ${t}`,
            period: EVER,
            sections: SALES_METRICS.map((m) => ({ kind: 'figure', title: m, widget: { type: 'number', metric: m, filter: { field: 'adCampaignId', op: 'is', value: c.id } } })),
            shares: [{ userId: sam, access: 'view' }],
          });
          seen[`${k.label}: report made`] = made.ok ? 'made' : made.error.code;
          wanted[`${k.label}: report made`] = 'made';
          if (made.ok) {
            const id = (made.data as { id: string }).id;
            const ran = await rest(h, SAM).call('reports.run', { id, timeZone: 'UTC' });
            let shown: unknown = ran.ok ? 'no figure' : ran.error.code === 'forbidden' ? 'no figure' : `${ran.error.code}: ${ran.error.message}`;
            if (ran.ok) {
              const sections = (ran.data as { sections: { title: string | null; result: unknown }[] }).sections;
              const leaked = sections.filter((s) => k.refused.includes(String(s.title)) && s.result !== null).map((s) => s.title);
              const text = JSON.stringify(sections.filter((s) => k.refused.includes(String(s.title))));
              const found = secrets.filter((x) => text.includes(x));
              if (leaked.length > 0 || found.length > 0) shown = { leaked, secrets: found };
            }
            seen[`${k.label}: report`] = shown;
            wanted[`${k.label}: report`] = 'no figure';
          }
        }
      });
    }
    expect.equal(seen, wanted, 'each Role is refused what it may not read and answered only what it sees');
  },

  'a Role without Opportunities or Payments still runs the ads library reports, their sales sections empty': async ({ h, expect }) => {
    const rights = { reporting: ['view', 'create'], marketing: ['view'], contacts: ['view'], settings: ['view'] };
    const sales = /^(Revenue|ROI|Sales|Cost per sale)/;
    const seen = await withRole(h, SAM, { rights }, async () => {
      const out: Record<string, unknown> = {};
      for (const library of ['meta-ads', 'google-ads']) {
        const made = await rest(h, SAM).call('reports.create', { name: `${library} ${tagOf()}`, library, period: EVER });
        if (!made.ok) {
          out[library] = `made: ${made.error.code}: ${made.error.message}`;
          continue;
        }
        const ran = await rest(h, SAM).call('reports.run', { id: (made.data as { id: string }).id, timeZone: 'UTC' });
        if (!ran.ok) {
          out[library] = `${ran.error.code}: ${ran.error.message}`;
          continue;
        }
        const sections = (ran.data as { sections: { title: string | null; state: string; result: unknown }[] }).sections;
        out[library] = {
          spend: sections.find((s) => s.title === 'Amount spent')?.state ?? 'absent',
          salesShown: sections.filter((s) => sales.test(String(s.title)) && s.result !== null).map((s) => s.title),
        };
      }
      return out;
    });
    expect.equal(seen, { 'meta-ads': { spend: 'ok', salesShown: [] }, 'google-ads': { spend: 'ok', salesShown: [] } }, 'each library report runs, its spend answered and no sales figure in it');
  },

  'a Role hiding the source counts no sale by it': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const c = await campaign(h, expect, `Hidden source ${t}`, 40);
    await deal(h, expect, pipe, await person(h, expect, 'Abe', { source: 'Referral' }), 210, { source: c.name });
    await deal(h, expect, pipe, await person(h, expect, 'Bea', { source: c.name }), 90);
    const rights = { contacts: ['view'], reporting: ['view'], marketing: ['view'], opportunities: ['view'], payments: ['view'] };
    const seen = await withRole(h, SAM, { rights, hiddenFields: ['source'] }, async () => {
      const r = await ask(h, 'ads.won-revenue', { by: ['adCampaignId'], campaign: c.id });
      return r.ok ? ((r.data as Res).rows.find((x) => x.key['adCampaignId'] === c.id)?.value ?? null) : r.error.code;
    });
    expect.equal(seen, null, 'with the source hidden, no sale counts for the Ad campaign its source names');
    expect.equal((await byCampaign(h, expect, 'ads.won-revenue', { c: c.id })), { c: money(300) }, 'while Sam’s own Role counts both');
  },

  'the ads formulas break down by Ad campaign, row by row': async ({ h, expect }) => {
    const t = tagOf();
    const pipe = await pipelineOf(h, expect);
    const both = await campaign(h, expect, `Both ${t}`, 200);
    const spendOnly = await campaign(h, expect, `Spend only ${t}`, 80);
    const salesOnly = await campaign(h, expect, `Sales only ${t}`, 0);
    await spends(h, expect, salesOnly, 0);
    await deal(h, expect, pipe, await person(h, expect, 'Cal', { source: both.name }), 500);
    await paid(h, expect, await person(h, expect, 'Dot', { source: both.name }), 100);
    await deal(h, expect, pipe, await person(h, expect, 'Eve', { source: salesOnly.name }), 300);

    const listed = expect.done<{ metrics: { key: string; breakdowns: string[] }[] }>(await rest(h, SAM).call('metrics.list', {}), 'listing the Metrics');
    const formulas = new Set(['ads.revenue', 'ads.sales', 'ads.revenue-after-spend', 'ads.roi', 'ads.cost-per-sale']);
    const refusals: Record<string, string> = {};
    for (const m of listed.metrics.filter((x) => x.breakdowns.length === 0)) {
      const outcome = await ask(h, m.key, { by: ['adCampaignId'] });
      if (outcome.ok) refusals[m.key] = 'answered rows though it lists no breakdown';
    }
    expect.equal(refusals, {}, 'no Metric that lists no breakdown answers one');
    for (const key of formulas) {
      const other = await ask(h, key, { by: ['utmCampaign'] });
      expect.refused(other, 'invalid_input', `${key} refuses a breakdown it does not list`);
    }

    const ids = { both: both.id, spendOnly: spendOnly.id, salesOnly: salesOnly.id };
    expect.equal(await byCampaign(h, expect, 'ads.revenue', ids), { both: money(600), spendOnly: null, salesOnly: money(300) }, 'revenue by Ad campaign');
    expect.equal(await byCampaign(h, expect, 'ads.revenue-after-spend', ids), { both: money(400), spendOnly: money(-80), salesOnly: money(300) }, 'after spend: a campaign with no sales counts its spend against nothing, one with no spend its revenue');
    expect.equal(await byCampaign(h, expect, 'ads.roi', ids), { both: 2, spendOnly: -1, salesOnly: null }, 'ROI: 400 over 200, minus all of 80, and none over no spend');
    expect.equal(await byCampaign(h, expect, 'ads.cost-per-sale', ids), { both: money(100), spendOnly: null, salesOnly: 0 }, 'cost per sale: 200 over 2, none over no sale, nothing spent over 1');
    const mine = { any: Object.values(ids).map((value) => ({ field: 'adCampaignId', op: 'is', value })) };
    for (const key of ['ads.revenue', 'ads.sales', 'ads.revenue-after-spend']) {
      const r = expect.done<Res>(await rest(h, SAM).call('metrics.query', { metric: key, period: EVER, timeZone: 'UTC', breakdowns: ['adCampaignId'], filter: mine }), `${key} of the three by Ad campaign`);
      const sum = r.rows.reduce((s, x) => s + (x.value ?? 0), 0);
      expect.equal(sum, r.total.value, `${key}’s rows make up its total`);
    }
  },
};

export default checks;
