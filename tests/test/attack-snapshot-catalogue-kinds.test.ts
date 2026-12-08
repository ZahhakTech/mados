// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const BRAND = 'Harbor Digital';
const FAKE_SECRET = 'whsec_fake_provider_for_tests_only';
const FAKE_CARD = 'tok_fake_visa';

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (subAccount: string | null = null): Driver => rest(OWNER, subAccount);
const lee = (): Driver => rest('Lee', 'Birch');
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 400)}` : `${o.error.code}: ${o.error.message}`);
const stamp = newId().slice(-6);

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

type Obj = Record<string, unknown>;
interface Money {
  amountMicros: number;
  currency: string;
}
interface Recurring {
  interval: string;
  every: number;
}
const money = (n: number, currency: string): Money => ({ amountMicros: Math.round(n * 1_000_000), currency });
const usd = (n: number): Money => money(n, 'USD');
const eur = (n: number): Money => money(n, 'EUR');
const gbp = (n: number): Money => money(n, 'GBP');
const MONTHLY: Recurring = { interval: 'month', every: 1 };
const YEARLY: Recurring = { interval: 'year', every: 1 };

interface Price {
  id: string;
  amount: Money;
  recurring: Recurring | null;
  active: boolean;
}
interface Variant {
  id: string;
  options: Record<string, string>;
  sku: string;
  stock: number | null;
  price: Money | null;
}
interface Product {
  id: string;
  name: string;
  description: string | null;
  prices: Price[];
  options: { option: string; values: string[] }[];
  variants: Variant[];
  allowBackorders: boolean;
  tags: { name: string }[];
  fields: Obj;
  deletedAt: string | null;
}
interface Plan {
  id: string;
  name: string;
  amount: Money;
  recurring: Recurring | null;
  status: 'on-sale' | 'withdrawn';
}
interface Offer {
  id: string;
  name: string;
  status: string;
  items: { kind: string; id: string }[];
  plans: Plan[];
  upsellOfferId: string | null;
  productId: string | null;
  paymentAccountId: string | null;
}
interface Course {
  id: string;
  name: string;
  status: string;
  certificateTemplateId: string | null;
}
interface Template {
  id: string;
  name: string;
  title: string;
  body: string;
  expiresDays: number | null;
  reminderDays: number | null;
  projectId: string | null;
}
interface Copied {
  kind: string;
  sourceId: string;
  newId: string;
  name: string;
  enabled: boolean;
}
interface Result {
  subAccountId: string;
  status: string;
  copied: Copied[];
  kept: { kind: string; name: string }[];
  error: string | null;
  warnings?: string[];
}
interface JobOut {
  jobId: string;
  status: string;
  results: Result[];
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function settled(): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function until<T>(fn: () => Promise<T | null>, what: string, tries = 60): Promise<T> {
  for (let i = 0; i < tries; i++) {
    await settled();
    const got = await fn();
    if (got !== null) return got;
    await pause(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function jobNow(jobId: string): Promise<JobOut> {
  const job = ok<{ jobs: JobOut[] }>(await owner().call('snapshots.history.get', { jobId }), 'reading the job').jobs[0];
  if (!job) throw new Error(`the job ${jobId} is not in the history`);
  return job;
}

async function jobOf(started: Outcome, what: string): Promise<JobOut> {
  const { jobId } = ok<{ jobId: string }>(started, what);
  return until(async () => {
    const job = await jobNow(jobId);
    return job.status === 'running' ? null : job;
  }, `${what}: the job ${jobId} to stop running`);
}

function resultIn(job: JobOut, place: string): Result {
  const found = job.results.find((r) => r.subAccountId === sub(place));
  if (!found) throw new Error(`no result for ${place}: ${JSON.stringify(job.results)}`);
  return found;
}

function copyOf(job: JobOut, place: string, kind: string, sourceId: string): string {
  const found = resultIn(job, place).copied.find((c) => c.kind === kind && c.sourceId === sourceId);
  if (!found) throw new Error(`no ${kind} ${sourceId} copied into ${place}: ${JSON.stringify(resultIn(job, place))}`);
  return found.newId;
}

async function readyAccount(place: string): Promise<string> {
  const d = owner(place);
  const { account } = ok<{ account: { id: string } }>(await d.call('payments.accounts.connect', { provider: 'fake' }), `connecting ${place}'s Payment account`);
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } });
  const signature = createHmac('sha256', FAKE_SECRET).update(payload).digest('hex');
  ok(await h.anonymous(BRAND).driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId: account.id, payload, signature }), `the provider readying ${place}'s account`);
  const listed = ok<{ accounts: { id: string; status: string }[] }>(await d.call('payments.accounts.list', {}), `${place}'s Payment accounts`).accounts;
  if (listed.find((a) => a.id === account.id)?.status !== 'ready') throw new Error(`${place}'s Payment account is not ready: ${JSON.stringify(listed)}`);
  return account.id;
}

const productNow = async (place: string, id: string): Promise<Product> => ok<Product>(await owner(place).call('payments.products.get', { id }), `${place}'s product ${id}`);
const offerNow = async (place: string, id: string): Promise<Offer> => ok<Offer>(await owner(place).call('memberships.offers.get', { id }), `${place}'s Offer ${id}`);
const courseNow = async (place: string, id: string): Promise<Course> => ok<Course>(await owner(place).call('memberships.courses.get', { id }), `${place}'s course ${id}`);
const templatesIn = async (place: string): Promise<Template[]> =>
  ok<{ templates: Template[] }>(await owner(place).call('memberships.certificates.templates.list', {}), `${place}'s certificate templates`).templates;

async function productsIn(place: string): Promise<{ id: string; name: string }[]> {
  return ok<{ products: { id: string; name: string }[] }>(await owner(place).call('payments.products.list', { limit: 200 }), `${place}'s products`).products;
}

const linkFor = (place: string, priceId: string): Promise<Outcome> => owner(place).call('payments.links.create', { name: `Link ${newId().slice(-6)}`, items: [{ priceId, quantity: 1 }] });

async function newestEntry(action: string, place: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [sub(place), action]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no ${action} entry in ${place}`);
  return id;
}

const sameMoney = (a: Money | null | undefined, b: Money): boolean => a !== null && a !== undefined && a.amountMicros === b.amountMicros && a.currency === b.currency;
const priceOf = (p: Product, amount: Money, recurring: Recurring | null): Price | undefined =>
  p.prices.find((x) => sameMoney(x.amount, amount) && (recurring === null ? x.recurring === null : x.recurring?.interval === recurring.interval));

const SKU_S = `ACME-MAT-S-${stamp}`;
const SKU_M = `ACME-MAT-M-${stamp}`;
const TAG = `wholesale-${stamp}`;
const LAYOUT_HEADING = `Certificate of completion ${stamp}`;

interface Source {
  account: string;
  project: string;
  template: string;
  yoga: string;
  breathing: string;
  product: string;
  oneTime: string;
  monthly: string;
  buyerEmail: string;
  invoice: { id: string; number: string };
  gold: Offer;
  platinum: Offer;
  openHouse: Offer;
}
let src: Source;
let snapId = '';
let first: JobOut;
let birchTemplatesBefore = 0;
const names = {
  product: `Starter kit ${stamp}`,
  gold: `Gold ${stamp}`,
  platinum: `Platinum ${stamp}`,
  openHouse: `Open house ${stamp}`,
  yoga: `Yoga foundations ${stamp}`,
  breathing: `Breathing basics ${stamp}`,
};

async function makeSource(): Promise<Source> {
  const acme = owner('Acme');
  const account = await readyAccount('Acme');

  const project = ok<{ id: string }>(
    await acme.call('builder.projects.create', {
      name: `Graduate print ${stamp}`,
      kind: 'print',
      pages: [{ path: 'index', document: { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: LAYOUT_HEADING } }] } }],
    }),
    'the certificate print layout',
  );
  const template = ok<Template>(
    await acme.call('memberships.certificates.templates.update', {
      name: `Yoga graduate ${stamp}`,
      title: 'Yoga foundations graduate',
      body: 'This certifies that {{ contact.first_name }} completed Yoga foundations.',
      expiresDays: 365,
      reminderDays: 30,
      projectId: project.id,
    }),
    'the certificate template',
  );
  const yoga = ok<{ id: string }>(
    await acme.call('memberships.courses.create', { name: names.yoga, modules: [{ name: 'Start here', lessons: [{ name: 'Welcome', kind: 'text', body: 'Hello and welcome.' }] }] }),
    'the course with a certificate',
  );
  ok(await acme.call('memberships.courses.update', { id: yoga.id, certificateTemplateId: template.id }), 'Yoga foundations issuing the certificate');
  const breathing = ok<{ id: string }>(
    await acme.call('memberships.courses.create', { name: names.breathing, modules: [{ name: 'Breath', lessons: [{ name: 'Box breathing', kind: 'text', body: 'In for four, hold for four.' }] }] }),
    'the course with no certificate',
  );

  const made = ok<Product>(
    await acme.call('payments.products.create', { name: names.product, description: 'A mat, a strap and a block.', prices: [{ amount: usd(49) }, { amount: eur(19), recurring: MONTHLY }], allowBackorders: true }),
    'the product',
  );
  ok(
    await acme.call('payments.products.update', {
      id: made.id,
      options: [{ option: 'Size', values: ['S', 'M'] }],
      variants: [
        { options: { Size: 'S' }, sku: SKU_S, stock: 5 },
        { options: { Size: 'M' }, sku: SKU_M, stock: 0, price: usd(55) },
      ],
    }),
    "the product's sizes",
  );
  const product = await productNow('Acme', made.id);
  const oneTime = priceOf(product, usd(49), null)?.id ?? '';
  const monthly = priceOf(product, eur(19), MONTHLY)?.id ?? '';
  ok(await acme.call('records.tags.add', { recordId: made.id, tags: [TAG] }), 'tagging the product');

  const buyerEmail = `odette.${stamp}@acme.example`;
  const buyer = ok<{ id: string }>(await acme.call('contacts.create', { firstName: 'Odette', lastName: `Marchetti${stamp}`, email: buyerEmail }), 'an Acme Contact');
  const invoice = ok<{ id: string; number: string }>(await acme.call('payments.invoices.create', { contactId: buyer.id, lines: [{ priceId: oneTime, quantity: 1 }] }), 'an Acme sale of the one-time price');

  const platinumMade = ok<Offer>(
    await acme.call('memberships.offers.create', { name: names.platinum, items: [{ kind: 'course', id: yoga.id }], plans: [{ name: 'Lifetime', amount: usd(199) }] }),
    'the Offer Platinum',
  );
  const goldMade = ok<Offer>(
    await acme.call('memberships.offers.create', {
      name: names.gold,
      description: 'Every class, every week.',
      items: [
        { kind: 'course', id: yoga.id },
        { kind: 'course', id: breathing.id },
      ],
      plans: [
        { name: 'Monthly', amount: usd(49), recurring: MONTHLY },
        { name: 'Yearly', amount: usd(490), recurring: YEARLY },
      ],
    }),
    'the Offer Gold',
  );
  ok(await acme.call('memberships.offers.update', { id: goldMade.id, upsellOfferId: platinumMade.id }), "Gold's upsell, Platinum");
  const openMade = ok<Offer>(await acme.call('memberships.offers.create', { name: names.openHouse, items: [{ kind: 'course', id: breathing.id }] }), 'the free Offer');
  for (const o of [platinumMade, goldMade, openMade]) ok(await acme.call('memberships.offers.publish', { id: o.id }), `publishing ${o.name}`);
  const gold = await offerNow('Acme', goldMade.id);
  const platinum = await offerNow('Acme', platinumMade.id);
  const openHouse = await offerNow('Acme', openMade.id);
  if (gold.productId === null || platinum.productId === null) throw new Error(`publishing the paid Offers made no products: ${JSON.stringify([gold, platinum])}`);

  return { account, project: project.id, template: template.id, yoga: yoga.id, breathing: breathing.id, product: made.id, oneTime, monthly, buyerEmail, invoice, gold, platinum, openHouse };
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  src = await makeSource();
  await readyAccount('Birch');
  const cedarAccounts = ok<{ accounts: { status: string }[] }>(await owner('Cedar').call('payments.accounts.list', {}), "Cedar's Payment accounts").accounts;
  if (cedarAccounts.some((a) => a.status === 'ready')) throw new Error(`Cedar should start with no ready Payment account: ${JSON.stringify(cedarAccounts)}`);
  const lantern = ok<{ id: string }>(await owner().call('brands.create', { name: `Lantern ${stamp}`, colours: { primary: '#5a2d82' } }), 'the Lantern Brand');
  ok(await owner().call('clients.update', { id: sub('Cedar'), brandId: lantern.id }), 'moving Cedar into Lantern');
  birchTemplatesBefore = (await templatesIn('Birch')).length;
  const snap = ok<{ id: string }>(
    await owner().call('snapshots.create', {
      name: `Studio catalogue ${stamp}`,
      fromSubAccountId: sub('Acme'),
      items: [
        { kind: 'product', id: src.product },
        { kind: 'membership-offer', id: src.gold.id },
        { kind: 'membership-offer', id: src.openHouse.id },
        { kind: 'course', id: src.breathing },
      ],
    }),
    'the Snapshot',
  );
  snapId = snap.id;
  first = await jobOf(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [sub('Birch'), sub('Cedar')] }), 'applying it to Birch and Cedar');
}, 15 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('(a) the Snapshot applied to Birch, which has a ready Payment account', () => {
  it('lands the product, the three Offers and both courses, done with no warning, the product on', () => {
    const r = resultIn(first, 'Birch');
    expect({ status: r.status, error: r.error, warnings: r.warnings ?? [], kinds: r.copied.map((c) => c.kind).sort(), product: r.copied.find((c) => c.kind === 'product')?.enabled }, JSON.stringify(r)).toEqual({
      status: 'done',
      error: null,
      warnings: [],
      kinds: ['course', 'course', 'membership-offer', 'membership-offer', 'membership-offer', 'product'],
      product: true,
    });
  });

  it("Birch's product holds its prices in their own currency, its sizes with their stock and SKUs of its own, and backorders; no tag; it sells through Birch's account", async () => {
    const p = await productNow('Birch', copyOf(first, 'Birch', 'product', src.product));
    const link = await linkFor('Birch', priceOf(p, eur(19), MONTHLY)?.id ?? newId());
    expect({
      name: p.name,
      description: p.description,
      prices: p.prices.filter((x) => x.active).map((x) => [x.amount.amountMicros, x.amount.currency, x.recurring?.interval ?? null]).sort(),
      options: p.options,
      variants: p.variants.map((v) => [v.options['Size'], v.stock, v.price?.amountMicros ?? null]).sort(),
      skus: p.variants.filter((v) => v.sku === SKU_S || v.sku === SKU_M).length,
      allowBackorders: p.allowBackorders,
      tags: p.tags.length,
      link: codeOf(link),
    }).toEqual({
      name: names.product,
      description: 'A mat, a strap and a block.',
      prices: [
        [19_000_000, 'EUR', 'month'],
        [49_000_000, 'USD', null],
      ],
      options: [{ option: 'Size', values: ['S', 'M'] }],
      variants: [
        ['M', 0, 55_000_000],
        ['S', 5, null],
      ],
      skus: 0,
      allowBackorders: true,
      tags: 0,
      link: 'ok',
    });
  });

  it("Gold is a draft opening Birch's own course copies, with its plans and no catalogue product yet", async () => {
    const gold = await offerNow('Birch', copyOf(first, 'Birch', 'membership-offer', src.gold.id));
    expect({
      status: gold.status,
      items: gold.items.map((i) => i.id).sort(),
      plans: gold.plans.map((p) => [p.name, p.amount.amountMicros, p.amount.currency, p.recurring?.interval ?? null, p.status]),
      productId: gold.productId,
    }).toEqual({
      status: 'draft',
      items: [copyOf(first, 'Birch', 'course', src.yoga), copyOf(first, 'Birch', 'course', src.breathing)].sort(),
      plans: [
        ['Monthly', 49_000_000, 'USD', 'month', 'on-sale'],
        ['Yearly', 490_000_000, 'USD', 'year', 'on-sale'],
      ],
      productId: null,
    });
  });

  it("regression: Gold's upsell names Birch's copy of Platinum after the apply", async () => {
    const gold = await offerNow('Birch', copyOf(first, 'Birch', 'membership-offer', src.gold.id));
    expect(gold.upsellOfferId).toBe(copyOf(first, 'Birch', 'membership-offer', src.platinum.id));
  });

  it("the course with a certificate issues a new template of Birch's, with its words, expiry, reminder and print layout; the course with none issues none", async () => {
    const yoga = await courseNow('Birch', copyOf(first, 'Birch', 'course', src.yoga));
    const breathing = await courseNow('Birch', copyOf(first, 'Birch', 'course', src.breathing));
    const templates = await templatesIn('Birch');
    const t = templates.find((x) => x.id === yoga.certificateTemplateId);
    const layout = t?.projectId ? await owner('Birch').call('builder.projects.get', { id: t.projectId }) : null;
    const heading = layout?.ok ? (layout.data as { pages?: { document?: { body?: { props?: { text?: string } }[] } }[] }).pages?.[0]?.document?.body?.[0]?.props?.text : undefined;
    expect({
      own: yoga.certificateTemplateId !== null && yoga.certificateTemplateId !== src.template,
      template: t === undefined ? null : [t.title, t.body, t.expiresDays, t.reminderDays],
      layout: t?.projectId !== null && t?.projectId !== src.project,
      heading,
      breathing: breathing.certificateTemplateId,
      newTemplates: templates.length - birchTemplatesBefore,
    }).toEqual({
      own: true,
      template: ['Yoga foundations graduate', 'This certifies that {{ contact.first_name }} completed Yoga foundations.', 365, 30],
      layout: true,
      heading: LAYOUT_HEADING,
      breathing: null,
      newTemplates: 1,
    });
  });

  it('applying the same version again copies nothing twice, and Gold then names Platinum as its upsell', async () => {
    const again = await jobOf(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [sub('Birch')] }), 'applying it to Birch again');
    const r = resultIn(again, 'Birch');
    const gold = await offerNow('Birch', copyOf(first, 'Birch', 'membership-offer', src.gold.id));
    expect({ status: r.status, copied: r.copied.map((c) => c.kind), upsell: gold.upsellOfferId }, JSON.stringify(r)).toEqual({
      status: 'done',
      copied: [],
      upsell: copyOf(first, 'Birch', 'membership-offer', src.platinum.id),
    });
  });

  it('publishing Gold in Birch makes its own product, and Birch sells one Gold and one Starter kit', async () => {
    const id = copyOf(first, 'Birch', 'membership-offer', src.gold.id);
    const gold = ok<Offer>(await owner('Birch').call('memberships.offers.publish', { id }), "publishing Birch's Gold");
    const products = await productsIn('Birch');
    expect({
      status: gold.status,
      own: gold.productId !== null && gold.productId !== src.gold.productId,
      golds: products.filter((p) => p.name === names.gold).map((p) => p.id),
      kits: products.filter((p) => p.name === names.product).length,
    }).toEqual({ status: 'published', own: true, golds: [gold.productId], kits: 1 });
  });
});

describe('(b) the Snapshot applied to Cedar, in another Brand with no Payment account', () => {
  it('nothing fails: the product and the Offers land, the product off', () => {
    const r = resultIn(first, 'Cedar');
    expect({ status: r.status, error: r.error, kinds: r.copied.map((c) => c.kind).sort(), product: r.copied.find((c) => c.kind === 'product')?.enabled }, JSON.stringify(r)).toEqual({
      status: 'done',
      error: null,
      kinds: ['course', 'course', 'membership-offer', 'membership-offer', 'membership-offer', 'product'],
      product: false,
    });
  });

  it('snapshots.history.get keeps a warning for the product and each paid Offer, none for the free one', async () => {
    const warnings = resultIn(await jobNow(first.jobId), 'Cedar').warnings ?? [];
    const names_ = (w: string): string[] => [names.product, names.gold, names.platinum, names.openHouse].filter((n) => w.includes(n));
    expect({
      product: warnings.some((w) => w.includes(names.product)),
      gold: warnings.some((w) => w.includes(names.gold)),
      platinum: warnings.some((w) => w.includes(names.platinum)),
      openHouse: warnings.some((w) => w.includes(names.openHouse)),
    }, JSON.stringify(warnings.map(names_))).toEqual({ product: true, gold: true, platinum: true, openHouse: false });
  });

  it('no payment link sells the copy while Cedar has no Payment account, and one does once an account is connected', async () => {
    const p = await productNow('Cedar', copyOf(first, 'Cedar', 'product', src.product));
    const price = priceOf(p, usd(49), null)?.id ?? newId();
    const before = await linkFor('Cedar', price);
    await readyAccount('Cedar');
    const after = await linkFor('Cedar', price);
    expect({ before: before.ok, after: codeOf(after) }, `${why(before)} | ${why(after)}`).toEqual({ before: false, after: 'ok' });
  });
});

describe('(c) version 2 updates Birch and Cedar', () => {
  let update: JobOut;
  let birchProduct = '';
  let birchGold = '';
  let birchYoga = '';
  let birchTemplate = '';
  let soldMonthly = '';
  let skusBefore: string[] = [];
  let birchInvoice = '';
  let ana = '';
  let ben = '';
  let anaPriceBefore = '';
  let certificate = '';

  async function buys(firstName: string, planId: string, slug: string): Promise<string> {
    const email = `${firstName.toLowerCase()}.${stamp}@birch.example`;
    const contact = ok<{ id: string }>(await owner('Birch').call('contacts.create', { firstName, lastName: `Lindqvist${stamp}`, email }), `${firstName}, a Birch Contact`);
    const visitor = h.anonymous(BRAND, 'Birch').driver('rest');
    const started = ok<{ checkoutId: string }>(await visitor.call('memberships.checkout.start', { portal: slug, offerId: birchGold, planId, customer: { email, firstName } }), `${firstName} starting Gold's checkout`);
    ok(await visitor.call('payments.checkouts.complete', { id: started.checkoutId, card: FAKE_CARD }), `${firstName} paying`);
    await until(async () => {
      const held = ok<{ entitlements: { offerId: string; status: string }[] }>(await owner('Birch').call('memberships.entitlements.list', { contactId: contact.id }), `${firstName}'s entitlements`).entitlements;
      return held.some((e) => e.offerId === birchGold && e.status === 'active') ? true : null;
    }, `${firstName} holding Gold`);
    return contact.id;
  }

  const subscriptionOf = async (contactId: string) =>
    ok<{ subscriptions: { contactId: string; priceId: string; status: string; cancelAtPeriodEnd: boolean }[] }>(await owner('Birch').call('payments.subscriptions.list', { contactId }), 'the subscriptions').subscriptions.find(
      (s) => s.contactId === contactId,
    );

  beforeAll(async () => {
    birchProduct = copyOf(first, 'Birch', 'product', src.product);
    birchGold = copyOf(first, 'Birch', 'membership-offer', src.gold.id);
    birchYoga = copyOf(first, 'Birch', 'course', src.yoga);
    birchTemplate = (await courseNow('Birch', birchYoga)).certificateTemplateId ?? '';
    const birch = owner('Birch');

    const p = await productNow('Birch', birchProduct);
    soldMonthly = priceOf(p, eur(19), MONTHLY)?.id ?? '';
    skusBefore = p.variants.map((v) => v.sku).sort();
    const client = ok<{ id: string }>(await birch.call('contacts.create', { firstName: 'Mira', lastName: `Okafor${stamp}`, email: `mira.${stamp}@birch.example` }), 'a Birch client');
    birchInvoice = ok<{ id: string }>(await birch.call('payments.invoices.create', { contactId: client.id, lines: [{ priceId: soldMonthly, quantity: 1 }] }), "Birch's sale of the monthly price").id;

    const gold = await offerNow('Birch', birchGold);
    if (gold.status !== 'published') ok(await birch.call('memberships.offers.publish', { id: birchGold }), "publishing Birch's Gold");
    const admin = rest('Birch Admin', 'Birch');
    ok(await admin.call('memberships.portal.update', { enabled: true, parts: { courses: true, catalogue: true } }), "opening Birch's portal");
    ok(await admin.call('memberships.portal.publish', {}), "publishing Birch's portal");
    const slug = ok<{ slug: string }>(await admin.call('memberships.portal.get', {}), "Birch's portal").slug;
    const planOf = (name: string) => gold.plans.find((x) => x.name === name)?.id ?? '';
    ana = await buys('Ana', planOf('Monthly'), slug);
    ben = await buys('Ben', planOf('Yearly'), slug);
    anaPriceBefore = (await subscriptionOf(ana))?.priceId ?? '';
    certificate = ok<{ certificates: { id: string }[] }>(await birch.call('memberships.certificates.issue', { templateId: birchTemplate, contactIds: [ana], courseId: birchYoga }), "Ana's certificate").certificates[0]?.id ?? '';

    const acme = owner('Acme');
    ok(await acme.call('payments.products.update', { id: src.product, prices: [{ id: src.monthly, amount: eur(21), recurring: MONTHLY }, { amount: gbp(39) }] }), 'the monthly price to 21 EUR, the USD price off, a GBP price');
    const acmeGold = await offerNow('Acme', src.gold.id);
    ok(await acme.call('memberships.offers.plans.update', { id: acmeGold.plans.find((x) => x.name === 'Monthly')?.id ?? '', amount: usd(59) }), "Gold's monthly plan to 59 USD");
    ok(await acme.call('memberships.offers.plans.withdraw', { id: acmeGold.plans.find((x) => x.name === 'Yearly')?.id ?? '' }), "Gold's yearly plan withdrawn");
    ok(await acme.call('memberships.certificates.templates.update', { id: src.template, title: 'Yoga foundations graduate, level one' }), "the certificate's new title");
    ok(await owner().call('snapshots.update', { id: snapId }), 'version 2');
    update = await jobOf(await owner().call('snapshots.update-applied', { id: snapId, version: 2, subAccountIds: [sub('Birch'), sub('Cedar')] }), 'updating Birch and Cedar to version 2');
  }, 10 * 60_000);

  it("replaces Birch's product, Gold and course in place, nothing kept or failed", () => {
    const r = resultIn(update, 'Birch');
    expect({ status: r.status, error: r.error, kept: r.kept, replaced: r.copied.map((c) => [c.kind, c.newId]).sort() }, JSON.stringify(r)).toEqual({
      status: 'done',
      error: null,
      kept: [],
      replaced: [
        ['course', birchYoga],
        ['membership-offer', birchGold],
        ['product', birchProduct],
      ],
    });
  });

  it('the price Birch sold stays as sold and a new price sells the new amount; the removed price stops selling; currencies and SKUs are kept', async () => {
    const p = await productNow('Birch', birchProduct);
    const sold = p.prices.find((x) => x.id === soldMonthly);
    const invoice = ok<{ invoices: { id: string; lines: { priceId: string | null; unitAmount: Money }[] }[] }>(await owner('Birch').call('payments.invoices.list', { limit: 100 }), "Birch's invoices").invoices.find(
      (i) => i.id === birchInvoice,
    );
    expect({
      sold: sold === undefined ? null : [sold.amount, sold.active],
      active: p.prices.filter((x) => x.active).map((x) => [x.amount.amountMicros, x.amount.currency, x.recurring?.interval ?? null]).sort(),
      usd: priceOf(p, usd(49), null)?.active ?? 'gone',
      invoice: invoice?.lines.map((l) => [l.priceId, l.unitAmount.amountMicros, l.unitAmount.currency]),
      skus: p.variants.map((v) => v.sku).sort(),
    }).toEqual({
      sold: [eur(19), false],
      active: [
        [21_000_000, 'EUR', 'month'],
        [39_000_000, 'GBP', null],
      ],
      usd: false,
      invoice: [[soldMonthly, 19_000_000, 'EUR']],
      skus: skusBefore,
    });
  });

  it("Gold's yearly plan is withdrawn and Ben, paying on it, keeps access and his subscription; Ana keeps the price she bought at; Birch still sells one Gold", async () => {
    const gold = await offerNow('Birch', birchGold);
    const benHolds = ok<{ entitlements: { offerId: string; status: string }[] }>(await owner('Birch').call('memberships.entitlements.list', { contactId: ben }), "Ben's entitlements").entitlements;
    const benSub = await subscriptionOf(ben);
    const anaSub = await subscriptionOf(ana);
    const products = await productsIn('Birch');
    expect({
      plans: gold.plans.map((p) => [p.name, p.amount.amountMicros, p.status]),
      ben: benHolds.some((e) => e.offerId === birchGold && e.status === 'active'),
      benSub: benSub === undefined ? null : [benSub.status, benSub.cancelAtPeriodEnd],
      anaPrice: anaSub?.priceId === anaPriceBefore,
      golds: products.filter((p) => p.name === names.gold).length,
    }).toEqual({
      plans: [
        ['Monthly', 59_000_000, 'on-sale'],
        ['Yearly', 490_000_000, 'withdrawn'],
      ],
      ben: true,
      benSub: ['active', false],
      anaPrice: true,
      golds: 1,
    });
  });

  it("the certificate template is changed in place: the course issues the same one, with the new title, and Ana's certificate still names it", async () => {
    const yoga = await courseNow('Birch', birchYoga);
    const templates = await templatesIn('Birch');
    const issued = ok<{ certificates: { id: string; templateId: string }[] }>(await owner('Birch').call('memberships.certificates.list', { templateId: birchTemplate }), "the template's certificates").certificates;
    expect({
      template: yoga.certificateTemplateId,
      title: templates.find((t) => t.id === birchTemplate)?.title,
      newTemplates: templates.length - birchTemplatesBefore,
      issued: issued.find((c) => c.id === certificate)?.templateId,
    }).toEqual({ template: birchTemplate, title: 'Yoga foundations graduate, level one', newTemplates: 1, issued: birchTemplate });
  });

  it("Cedar, with its Payment account connected since, takes version 2 with no payment warning, and its Gold names Cedar's Platinum", async () => {
    const r = resultIn(await jobNow(update.jobId), 'Cedar');
    const gold = await offerNow('Cedar', copyOf(first, 'Cedar', 'membership-offer', src.gold.id));
    expect({
      status: r.status,
      error: r.error,
      warned: (r.warnings ?? []).filter((w) => w.includes(names.product) || w.includes(names.gold)),
      upsell: gold.upsellOfferId,
    }).toEqual({ status: 'done', error: null, warned: [], upsell: copyOf(first, 'Cedar', 'membership-offer', src.platinum.id) });
  });
});

describe('(d) an Offer placed while the course it opens is not', () => {
  let snap = '';
  let silver = '';
  let pilates = '';
  let v1: JobOut;
  let v2: JobOut;
  let silverAfterV1: Offer;

  beforeAll(async () => {
    const acme = owner('Acme');
    pilates = ok<{ id: string }>(await acme.call('memberships.courses.create', { name: `Pilates ${stamp}`, modules: [{ name: 'Mat work', lessons: [{ name: 'The hundred', kind: 'text', body: 'Breathe and pump.' }] }] }), 'Pilates').id;
    silver = ok<{ id: string }>(await acme.call('memberships.offers.create', { name: `Silver ${stamp}`, items: [{ kind: 'course', id: pilates }] }), 'Silver').id;
    ok(await acme.call('memberships.courses.delete', { id: pilates }), 'Pilates to the trash');
    snap = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Silver kit ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'membership-offer', id: silver }] }), 'the Silver Snapshot').id;
    v1 = await jobOf(await owner().call('snapshots.apply', { id: snap, subAccountIds: [sub('Birch')] }), 'applying it to Birch');
    silverAfterV1 = await offerNow('Birch', copyOf(v1, 'Birch', 'membership-offer', silver));
    ok(await owner('Acme').call('activity-log.undo', { entryId: await newestEntry('memberships.courses.delete', 'Acme') }), 'Pilates back from the trash');
    ok(await owner().call('snapshots.update', { id: snap }), 'version 2, holding Pilates');
    v2 = await jobOf(await owner().call('snapshots.update-applied', { id: snap, version: 2, subAccountIds: [sub('Birch')] }), 'updating Birch to version 2');
  }, 10 * 60_000);

  it('version 1 leaves the trashed course out, and Silver lands in Birch opening nothing', () => {
    const r = resultIn(v1, 'Birch');
    expect({ status: r.status, kinds: r.copied.map((c) => c.kind), items: silverAfterV1.items }, JSON.stringify(r)).toEqual({ status: 'done', kinds: ['membership-offer'], items: [] });
  });

  it("regression: version 2 places the course in Birch and re-points Birch's Silver to it", async () => {
    const r = resultIn(v2, 'Birch');
    const course = r.copied.find((c) => c.kind === 'course' && c.sourceId === pilates)?.newId ?? null;
    const copy = await offerNow('Birch', copyOf(v1, 'Birch', 'membership-offer', silver));
    expect({ status: r.status, course: course !== null, items: copy.items }, JSON.stringify(r)).toEqual({ status: 'done', course: true, items: [{ kind: 'course', id: course }] });
  });
});

describe("(e) an Offer's own catalogue product, and a product with no price on sale", () => {
  const productsHeld = async (snapshot: string): Promise<{ sourceId: string; name: string }[]> => {
    const got = ok<{ versions: { version: number; items: { kind: string; sourceId: string; name: string }[] }[] }>(await owner().call('snapshots.get', { id: snapshot }), 'reading the Snapshot');
    const latest = got.versions.reduce<(typeof got.versions)[number] | undefined>((a, v) => (a === undefined || v.version > a.version ? v : a), undefined);
    return (latest?.items ?? []).filter((i) => i.kind === 'product').map((i) => ({ sourceId: i.sourceId, name: i.name }));
  };

  it("taking every product leaves out the products Gold and Platinum sell, and holds the Starter kit", async () => {
    const snap = ok<{ id: string }>(await owner().call('snapshots.create', { name: `All products ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'product', all: true }] }), 'a Snapshot of every product');
    const held = (await productsHeld(snap.id)).map((p) => p.sourceId);
    expect({ kit: held.includes(src.product), gold: held.includes(src.gold.productId ?? ''), platinum: held.includes(src.platinum.productId ?? '') }).toEqual({ kit: true, gold: false, platinum: false });
  });

  it("regression: choosing Gold's catalogue product by its id puts it in the Snapshot as a product of its own, and Cedar ends with two Gold products", async () => {
    const made = await owner().call('snapshots.create', { name: `Gold's product ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'product', id: src.gold.productId ?? '' }] });
    const snapshot = made.ok ? (made.data as { id: string }).id : '';
    const held = made.ok ? (await productsHeld(snapshot)).map((p) => p.sourceId) : [];
    if (made.ok && held.length > 0) await jobOf(await owner().call('snapshots.apply', { id: snapshot, subAccountIds: [sub('Cedar')] }), "applying it to Cedar");
    ok(await owner('Cedar').call('memberships.offers.publish', { id: copyOf(first, 'Cedar', 'membership-offer', src.gold.id) }), "publishing Cedar's Gold");
    const golds = (await productsIn('Cedar')).filter((p) => p.name === names.gold).length;
    expect({ held: held.includes(src.gold.productId ?? ''), golds }, why(made)).toEqual({ held: false, golds: 1 });
  });

  it('regression: a product with no price on sale stops a Snapshot taking every product', async () => {
    const acme = owner('Acme');
    const mug = ok<{ id: string }>(await acme.call('payments.products.create', { name: `Retired mug ${stamp}`, prices: [{ amount: usd(12) }] }), 'a product');
    ok(await acme.call('payments.products.update', { id: mug.id, prices: [] }), 'its price off sale');
    const made = await owner().call('snapshots.create', { name: `All products again ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'product', all: true }] });
    const held = made.ok ? (await productsHeld((made.data as { id: string }).id)).map((p) => p.sourceId) : [];
    expect({ code: codeOf(made), kit: held.includes(src.product) }, why(made)).toEqual({ code: 'ok', kit: true });
  });
});

describe('(f) `into`, new copies, other places and undo', () => {
  type Rights = Record<string, readonly string[]>;
  let roles = 0;
  const CREATE_ONLY: Rights = { payments: ['view', 'create'], memberships: ['view', 'create'], contacts: ['view'] };
  const DEFINITION = { name: 'Taken over', prices: [{ amount: usd(1) }] };
  const OFFER_DEFINITION = { name: 'Taken over', items: [], plans: [] };
  let birchProduct = '';
  let birchGold = '';

  async function asLee<T>(rights: Rights, fn: () => Promise<T>): Promise<T> {
    const role = ok<{ id: string }>(
      await owner().call('roles.create', { name: `Catalogue ${stamp} ${++roles}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) }),
      'a Role for Lee',
    );
    ok(await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { roleId: role.id } }), 'Lee on it');
    try {
      return await fn();
    } finally {
      ok(await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { builtIn: 'user' } }), 'Lee back on User');
    }
  }

  beforeAll(() => {
    birchProduct = copyOf(first, 'Birch', 'product', src.product);
    birchGold = copyOf(first, 'Birch', 'membership-offer', src.gold.id);
  });

  it('a Role that may only create is refused `into` on a product and an Offer (a definition, an id that names nothing), and both are as they were', async () => {
    const productBefore = await productNow('Birch', birchProduct);
    const offerBefore = await offerNow('Birch', birchGold);
    const out = await asLee(CREATE_ONLY, async () => ({
      update: codeOf(await lee().call('payments.products.update', { id: birchProduct, name: 'Renamed by Lee' })),
      product: await lee().call('payments.products.copy', { definition: DEFINITION, into: birchProduct }),
      productNothing: await lee().call('payments.products.copy', { definition: DEFINITION, into: newId() }),
      offer: await lee().call('memberships.offers.copy', { definition: OFFER_DEFINITION, into: birchGold }),
      offerNothing: await lee().call('memberships.offers.copy', { definition: OFFER_DEFINITION, into: newId() }),
    }));
    expect(
      { update: out.update, product: codeOf(out.product), productNothing: codeOf(out.productNothing), offer: codeOf(out.offer), offerNothing: codeOf(out.offerNothing) },
      `${why(out.product)} | ${why(out.offer)}`,
    ).toEqual({ update: 'forbidden', product: 'forbidden', productNothing: 'forbidden', offer: 'forbidden', offerNothing: 'forbidden' });
    expect({ product: await productNow('Birch', birchProduct), offer: await offerNow('Birch', birchGold) }).toEqual({ product: productBefore, offer: offerBefore });
  });

  it('the same Role makes new copies, from a definition and of an item by its id, leaving the originals as they were', async () => {
    const productBefore = await productNow('Birch', birchProduct);
    const offerBefore = await offerNow('Birch', birchGold);
    const out = await asLee(CREATE_ONLY, async () => ({
      product: await lee().call('payments.products.copy', { definition: { ...DEFINITION, name: `Lee's kit ${stamp}` } }),
      productById: await lee().call('payments.products.copy', { id: birchProduct }),
      offer: await lee().call('memberships.offers.copy', { definition: { ...OFFER_DEFINITION, name: `Lee's Offer ${stamp}` } }),
      offerById: await lee().call('memberships.offers.copy', { id: birchGold }),
    }));
    const byId = ok<Product>(out.productById, 'a copy of the product by id');
    const offerById = ok<Offer>(out.offerById, 'a copy of Gold by id');
    expect({
      product: codeOf(out.product),
      offer: codeOf(out.offer),
      byId: [byId.id === birchProduct, byId.name, byId.prices.some((p) => productBefore.prices.some((q) => q.id === p.id))],
      offerById: [offerById.id === birchGold, offerById.status, offerById.productId],
    }, `${why(out.product)} | ${why(out.offer)}`).toEqual({
      product: 'ok',
      offer: 'ok',
      byId: [false, `${names.product} (copy)`, false],
      offerById: [false, 'draft', null],
    });
    expect({ product: await productNow('Birch', birchProduct), offer: await offerNow('Birch', birchGold) }).toEqual({ product: productBefore, offer: offerBefore });
  });

  it('with edit in Payments, `into` changes a product in place, keeping its id', async () => {
    const mine = ok<Product>(await owner('Birch').call('payments.products.create', { name: `Block ${stamp}`, prices: [{ amount: usd(9) }] }), "Birch's own product");
    const out = await asLee({ payments: ['view', 'create', 'edit'] }, async () => lee().call('payments.products.copy', { definition: { name: `Cork block ${stamp}`, prices: [{ amount: gbp(8) }] }, into: mine.id }));
    const after = await productNow('Birch', mine.id);
    expect({ code: codeOf(out), id: ok<Product>(out, 'the change').id, name: after.name, active: after.prices.filter((p) => p.active).map((p) => p.amount) }, why(out)).toEqual({
      code: 'ok',
      id: mine.id,
      name: `Cork block ${stamp}`,
      active: [gbp(8)],
    });
  });

  it("another Sub-account's and another Account's `into` and exports are not found, as ids that name nothing, and Birch's copies are as they were", async () => {
    const productBefore = await productNow('Birch', birchProduct);
    const offerBefore = await offerNow('Birch', birchGold);
    const acme = owner('Acme');
    const kestrel = rest(KESTREL, 'Kestrel');
    const out = {
      acme: why(await acme.call('payments.products.copy', { definition: DEFINITION, into: birchProduct })),
      acmeNothing: why(await acme.call('payments.products.copy', { definition: DEFINITION, into: newId() })),
      kestrel: why(await kestrel.call('payments.products.copy', { definition: DEFINITION, into: birchProduct })),
      kestrelNothing: why(await kestrel.call('payments.products.copy', { definition: DEFINITION, into: newId() })),
      kestrelOffer: why(await kestrel.call('memberships.offers.copy', { definition: OFFER_DEFINITION, into: birchGold })),
      kestrelOfferNothing: why(await kestrel.call('memberships.offers.copy', { definition: OFFER_DEFINITION, into: newId() })),
      exportProduct: codeOf(await kestrel.call('payments.products.export', { id: birchProduct })),
      exportOffer: codeOf(await kestrel.call('memberships.offers.export', { id: birchGold })),
      copyById: codeOf(await kestrel.call('payments.products.copy', { id: birchProduct })),
      apply: codeOf(await owner().call('snapshots.apply', { id: snapId, subAccountIds: [sub('Kestrel')] })),
    };
    expect(out.acme).toMatch(/^not_found/);
    expect(out.acme).toBe(out.acmeNothing);
    expect(out.kestrel).toMatch(/^not_found/);
    expect(out.kestrel).toBe(out.kestrelNothing);
    expect(out.kestrelOffer).toMatch(/^not_found/);
    expect(out.kestrelOffer).toBe(out.kestrelOfferNothing);
    expect({ exportProduct: out.exportProduct, exportOffer: out.exportOffer, copyById: out.copyById, apply: out.apply }).toEqual({ exportProduct: 'not_found', exportOffer: 'not_found', copyById: 'not_found', apply: 'not_found' });
    expect({ product: await productNow('Birch', birchProduct), offer: await offerNow('Birch', birchGold) }).toEqual({ product: productBefore, offer: offerBefore });
  });

  it("undoing Lee's new copies takes the product and the Offer away", async () => {
    const made = await asLee(CREATE_ONLY, async () => ({
      product: ok<Product>(await lee().call('payments.products.copy', { definition: { ...DEFINITION, name: `Undone kit ${stamp}` } }), "Lee's product copy"),
      productEntry: await newestEntry('payments.products.copy', 'Birch'),
      offer: ok<Offer>(await lee().call('memberships.offers.copy', { definition: { ...OFFER_DEFINITION, name: `Undone Offer ${stamp}` } }), "Lee's Offer copy"),
      offerEntry: await newestEntry('memberships.offers.copy', 'Birch'),
    }));
    const undo = {
      product: codeOf(await owner('Birch').call('activity-log.undo', { entryId: made.productEntry })),
      offer: codeOf(await owner('Birch').call('activity-log.undo', { entryId: made.offerEntry })),
    };
    const product = await owner('Birch').call('payments.products.get', { id: made.product.id });
    const offer = await owner('Birch').call('memberships.offers.get', { id: made.offer.id });
    expect({
      undo,
      productGone: product.ok ? (product.data as Product).deletedAt !== null : product.error.code === 'not_found',
      offer: codeOf(offer),
      listed: (await productsIn('Birch')).some((p) => p.id === made.product.id),
    }).toEqual({ undo: { product: 'ok', offer: 'ok' }, productGone: true, offer: 'not_found', listed: false });
  });
});

describe('(g) Shared items, and what an export and a Snapshot never hold', () => {
  it('Shared items refuse a product and an Offer', async () => {
    const out: Record<string, string> = {};
    for (const kind of ['product', 'membership-offer']) {
      const made = await owner().call('shared-items.create', { kind, name: `Not shared ${kind} ${stamp}`, definition: {} });
      out[kind] = made.ok ? 'ok' : `${made.error.code} ${(made.error.fields ?? []).map((f) => f.path).join(',')}`;
    }
    expect(out).toEqual({ product: 'invalid_input kind', 'membership-offer': 'invalid_input kind' });
  });

  it("Acme's product holds the tag and the SKUs that nothing else may carry", async () => {
    const p = await productNow('Acme', src.product);
    expect({ tag: p.tags.some((t) => t.name === TAG), skus: p.variants.map((v) => v.sku).sort() }).toEqual({ tag: true, skus: [SKU_S, SKU_M].sort() });
  });

  const secrets = (): Record<string, string> => ({
    skuS: SKU_S,
    skuM: SKU_M,
    tag: TAG,
    paymentAccount: src.account,
    invoice: src.invoice.id,
    invoiceNumber: src.invoice.number,
    buyer: src.buyerEmail,
    goldProduct: src.gold.productId ?? '',
    platinumProduct: src.platinum.productId ?? '',
  });
  const found = (text: string): string[] => Object.entries(secrets()).filter(([, v]) => v !== '' && text.includes(v)).map(([k]) => k);

  it("payments.products.export and memberships.offers.export hold no sale, SKU, tag, catalogue product or Payment account", async () => {
    const acme = owner('Acme');
    const product = ok<{ definition: Obj }>(await acme.call('payments.products.export', { id: src.product }), "exporting Acme's product");
    const gold = ok<{ definition: Obj }>(await acme.call('memberships.offers.export', { id: src.gold.id }), 'exporting Gold');
    expect({
      product: found(JSON.stringify(product)),
      productKeys: ['sku', 'tags', 'fields', 'paymentAccountId'].filter((k) => JSON.stringify(product.definition).includes(`"${k}"`)),
      gold: found(JSON.stringify(gold)),
      goldKeys: ['productId', 'paymentAccountId', 'priceId'].filter((k) => JSON.stringify(gold.definition).includes(`"${k}"`)),
    }).toEqual({ product: [], productKeys: [], gold: [], goldKeys: [] });
  });

  it("the Snapshot's files, every version, hold none of them either", async () => {
    const got = ok<{ files: { path: string; contentBase64: string }[] | null }>(await owner().call('snapshots.get', { id: snapId, files: true }), "the Snapshot's files");
    const text = (got.files ?? []).map((f) => Buffer.from(f.contentBase64, 'base64').toString('utf8')).join('\n');
    expect({ files: (got.files ?? []).length > 1, found: found(text) }).toEqual({ files: true, found: [] });
  });
});

describe('(h) a copy re-pointed once what it refers to is placed', () => {
  interface Agent {
    id: string;
    workflowIds: string[];
    needs: { kind: string; name: string }[];
  }
  interface Workflow {
    id: string;
    name: string;
    draft: { steps?: { id: string; kind: string; workflowIds?: string[] }[] };
  }
  const agentNow = async (place: string, id: string): Promise<Agent> => ok<Agent>(await owner(place).call('live-ai-agents.get', { id }), `${place}'s agent ${id}`);
  const workflowNow = async (place: string, id: string): Promise<Workflow> => ok<Workflow>(await owner(place).call('workflows.get', { id }), `${place}'s workflow ${id}`);
  const noteStep = (id: string) => ({ id, kind: 'note', body: 'Hello', next: null });
  const manual = (steps: Record<string, unknown>[]) => ({ format: 1, triggers: [], steps, settings: {} });

  it("an agent enrolling Contacts in a workflow it brings names Birch's copy of the workflow after one apply, and needs nothing", async () => {
    const acme = owner('Acme');
    const wf = ok<{ id: string }>(await acme.call('workflows.create', { name: `Welcome series ${stamp}`, type: 'marketing', from: manual([noteStep(`n${stamp}`)]) }), 'the workflow');
    const agent = ok<{ id: string }>(await acme.call('live-ai-agents.create', { name: `Front desk ${stamp}`, instructions: { prompt: 'Answer questions about the studio.' }, workflowIds: [wf.id] }), 'the agent');
    const snapshot = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Desk kit ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'live-ai-agent', id: agent.id }] }), 'the agent Snapshot').id;
    const job = await jobOf(await owner().call('snapshots.apply', { id: snapshot, subAccountIds: [sub('Birch')] }), 'applying it to Birch');
    const r = resultIn(job, 'Birch');
    const copy = await agentNow('Birch', copyOf(job, 'Birch', 'live-ai-agent', agent.id));
    expect(
      { status: r.status, agents: r.copied.filter((c) => c.kind === 'live-ai-agent').length, workflowIds: copy.workflowIds, needs: copy.needs },
      JSON.stringify(r),
    ).toEqual({ status: 'done', agents: 1, workflowIds: [copyOf(job, 'Birch', 'workflow', wf.id)], needs: [] });
  });

  it("regression: a workflow adding Contacts to a later workflow of the same Snapshot names Birch's copy of it after one apply", async () => {
    const acme = owner('Acme');
    const later = ok<{ id: string }>(await acme.call('workflows.create', { name: `Follow-up ${stamp}`, type: 'marketing', from: manual([noteStep(`f${stamp}`)]) }), 'the later workflow');
    const step = `add${stamp}`;
    const first = ok<{ id: string }>(
      await acme.call('workflows.create', { name: `Intake ${stamp}`, type: 'marketing', from: manual([{ id: step, kind: 'workflow', action: 'add', workflowIds: [later.id], next: null }]) }),
      'the first workflow',
    );
    const snapshot = ok<{ id: string }>(
      await owner().call('snapshots.create', {
        name: `Intake kit ${stamp}`,
        fromSubAccountId: sub('Acme'),
        items: [
          { kind: 'workflow', id: first.id },
          { kind: 'workflow', id: later.id },
        ],
      }),
      'the workflow Snapshot',
    ).id;
    const job = await jobOf(await owner().call('snapshots.apply', { id: snapshot, subAccountIds: [sub('Birch')] }), 'applying it to Birch');
    const r = resultIn(job, 'Birch');
    const copy = r.copied.find((c) => c.kind === 'workflow' && c.sourceId === first.id);
    const added = copy ? (await workflowNow('Birch', copy.newId)).draft.steps?.find((s) => s.id === step)?.workflowIds : undefined;
    const laterCopy = r.copied.find((c) => c.kind === 'workflow' && c.sourceId === later.id)?.newId ?? null;
    expect({ status: r.status, added }, JSON.stringify(r)).toEqual({ status: 'done', added: [laterCopy] });
  });

  describe('a copy edited where it landed', () => {
    let bronze = '';
    let barre = '';
    let snapshot = '';
    let v1: JobOut;
    let v2: JobOut;
    const itemsAfterV1: Record<string, unknown> = {};
    const bronzeName = `Bronze ${stamp}`;
    const edited = (place: string) => `${place}'s own words for Bronze`;

    beforeAll(async () => {
      const acme = owner('Acme');
      barre = ok<{ id: string }>(await acme.call('memberships.courses.create', { name: `Barre ${stamp}`, modules: [{ name: 'At the barre', lessons: [{ name: 'Plies', kind: 'text', body: 'Heels together.' }] }] }), 'Barre').id;
      bronze = ok<{ id: string }>(await acme.call('memberships.offers.create', { name: bronzeName, description: 'Barre for everyone.', items: [{ kind: 'course', id: barre }] }), 'Bronze').id;
      ok(await acme.call('memberships.courses.delete', { id: barre }), 'Barre to the trash');
      snapshot = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Bronze kit ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'membership-offer', id: bronze }] }), 'the Bronze Snapshot').id;
      v1 = await jobOf(await owner().call('snapshots.apply', { id: snapshot, subAccountIds: [sub('Birch'), sub('Cedar')] }), 'applying it to Birch and Cedar');
      for (const place of ['Birch', 'Cedar']) itemsAfterV1[place] = (await offerNow(place, copyOf(v1, place, 'membership-offer', bronze))).items;
      for (const place of ['Birch', 'Cedar']) ok(await owner(place).call('memberships.offers.update', { id: copyOf(v1, place, 'membership-offer', bronze), description: edited(place) }), `${place} editing its Bronze`);
      ok(await owner('Acme').call('activity-log.undo', { entryId: await newestEntry('memberships.courses.delete', 'Acme') }), 'Barre back from the trash');
      ok(await owner().call('snapshots.update', { id: snapshot }), 'version 2, holding Barre');
      v2 = await jobOf(
        await owner().call('snapshots.update-applied', { id: snapshot, version: 2, subAccountIds: [sub('Birch'), sub('Cedar')], replace: [{ subAccountId: sub('Cedar'), kind: 'membership-offer', name: bronzeName }] }),
        'updating Birch and Cedar to version 2',
      );
    }, 10 * 60_000);

    it('version 1 lands Bronze in both opening nothing', () => {
      const seen: Record<string, unknown> = {};
      for (const place of ['Birch', 'Cedar']) seen[place] = { status: resultIn(v1, place).status, items: itemsAfterV1[place] };
      expect(seen).toEqual({ Birch: { status: 'done', items: [] }, Cedar: { status: 'done', items: [] } });
    });

    it("version 2 places Barre in Birch but keeps Birch's edited Bronze as it is, opening nothing, and says it kept it", async () => {
      const r = resultIn(v2, 'Birch');
      const copy = await offerNow('Birch', copyOf(v1, 'Birch', 'membership-offer', bronze));
      expect(
        { status: r.status, course: r.copied.some((c) => c.kind === 'course' && c.sourceId === barre), kept: r.kept, items: copy.items, description: (copy as Offer & { description?: string }).description },
        JSON.stringify(r),
      ).toEqual({ status: 'done', course: true, kept: [{ kind: 'membership-offer', name: bronzeName }], items: [], description: edited('Birch') });
    });

    it("replace naming Cedar's Bronze re-points it to Cedar's Barre in the same job", async () => {
      const r = resultIn(v2, 'Cedar');
      const course = r.copied.find((c) => c.kind === 'course' && c.sourceId === barre)?.newId ?? null;
      const copy = await offerNow('Cedar', copyOf(v1, 'Cedar', 'membership-offer', bronze));
      expect({ status: r.status, kept: r.kept, items: copy.items }, JSON.stringify(r)).toEqual({ status: 'done', kept: [], items: [{ kind: 'course', id: course }] });
    });

    it("applying version 2 to Birch again with replace naming Bronze re-points Birch's Bronze to Birch's Barre", async () => {
      const course = copyOf(v2, 'Birch', 'course', barre);
      const again = await jobOf(
        await owner().call('snapshots.apply', { id: snapshot, version: 2, subAccountIds: [sub('Birch')], replace: [{ subAccountId: sub('Birch'), kind: 'membership-offer', name: bronzeName }] }),
        'applying version 2 to Birch with replace',
      );
      const r = resultIn(again, 'Birch');
      const copy = await offerNow('Birch', copyOf(v1, 'Birch', 'membership-offer', bronze));
      expect({ status: r.status, kept: r.kept, items: copy.items }, JSON.stringify(r)).toEqual({ status: 'done', kept: [], items: [{ kind: 'course', id: course }] });
    });
  });
});
