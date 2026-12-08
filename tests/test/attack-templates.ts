// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TEMPLATE_LISTS, TEMPLATE_TYPES, TemplateCard, cardMatches, type TemplateType } from '@mados/shared/templates';
import { newId } from '@mados/shared';
import type { RoleAction } from '@mados/tools';
import * as z from 'zod';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { connectPage } from './attack-conversations.ts';
import { KESTREL, OWNER, acct, asRole, code, inSub, ok, said, sub } from './attack-shared.ts';

export { OWNER } from './attack-shared.ts';

export const SAVED_TYPES = ['email', 'social', 'ad', 'whatsapp', 'snippet', 'document', 'project', 'certificate', 'invoice', 'estimate'] as const satisfies readonly TemplateType[];
type SavedType = (typeof SAVED_TYPES)[number];
type Place = 'Acme' | 'Birch';

const SNIPPET_FOLDER = 'Opening hours';
const AD_CATEGORY = 'Dentist';
const DOC = [{ type: 'heading', props: { text: 'Spring offer' } }, { type: 'text', props: { text: 'Book your tune-up this week.' } }];
const DOC_BODY = { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: 'Service agreement' } }, { type: 'signature', props: { signer: 'Client' } }] };
const NEW_CONTACTS = { type: 'number', title: 'New Contacts', metric: 'contacts.new' };
const dollars = (units: number, currency = 'USD') => ({ amountMicros: units * 1_000_000, currency });
const projectDefinition = (title: string) => ({ roles: ['Account manager'], tasks: [{ title, dueAfterDays: 1, role: 'Account manager', parent: null, waitsOn: [], status: 'To do' }] });

export interface Saved {
  id: string;
  name: string;
}

export interface Fixture {
  tag: string;
  saved: Record<Place, Record<SavedType, Saved>>;
  linked: { social: string; project: string };
  dashboards: { harbor: string; kestrel: string };
}

export function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function idOf(data: unknown, what: string): string {
  const d = data as Record<string, unknown>;
  for (const value of [d['id'], ...['template', 'snippet', 'dashboard', 'adCampaign', 'campaign', 'adTemplate'].map((k) => (d[k] as { id?: unknown } | undefined)?.id)]) if (typeof value === 'string') return value;
  throw new Error(`${what} answered no id: ${JSON.stringify(data).slice(0, 300)}`);
}

const made = new WeakMap<Harness, Promise<Fixture>>();

export function fixture(h: Harness): Promise<Fixture> {
  let out = made.get(h);
  if (!out) {
    out = makeFixture(h);
    made.set(h, out);
  }
  return out;
}

async function makeFixture(h: Harness): Promise<Fixture> {
  const tag = newId().slice(-8);
  const saved = { Acme: await savedIn(h, 'Acme', tag), Birch: await savedIn(h, 'Birch', tag) };
  const owner = acct(h);
  const linkedCopy = async (kind: string, definition: unknown): Promise<string> => {
    const item = ok<{ id: string }>(await owner.call('shared-items.create', { kind, name: `Harbor ${kind} ${tag}`, definition }), `making Harbor's ${kind}`);
    const linked = ok<{ item: { copies: { subAccountId: string; objectId: string }[] } }>(await owner.call('shared-items.link', { id: item.id, subAccountIds: [sub(h, 'Acme')] }), `linking Harbor's ${kind} to Acme`);
    const copy = linked.item.copies.find((c) => c.subAccountId === sub(h, 'Acme'));
    must(copy, `Acme has no copy of Harbor's ${kind}: ${JSON.stringify(linked.item.copies)}`);
    return copy.objectId;
  };
  const linked = {
    social: await linkedCopy('campaign-template', { text: 'Tip: book your spring tune-up before the rush.' }),
    project: await linkedCopy('project-template', projectDefinition('Kick-off call')),
  };
  const dashboardTemplate = async (who: string, place: string, name: string): Promise<string> => {
    const d = inSub(h, place, who);
    const board = idOf(ok(await d.call('dashboards.create', { name: `${name} board`, widgets: [NEW_CONTACTS] }), `${place} making a dashboard`), 'dashboards.create');
    return idOf(ok(await d.call('dashboard-templates.create', { dashboardId: board, name }), `${place} saving a dashboard template`), 'dashboard-templates.create');
  };
  const dashboards = { harbor: await dashboardTemplate(OWNER, 'Acme', `Harbor overview ${tag}`), kestrel: await dashboardTemplate(KESTREL, 'Kestrel', `Kestrel overview ${tag}`) };
  return { tag, saved, linked, dashboards };
}

async function savedIn(h: Harness, place: Place, tag: string): Promise<Record<SavedType, Saved>> {
  const d = inSub(h, place);
  const name = (kind: string) => `${place} Spring ${kind} ${tag}`;
  const one = async (kind: SavedType, tool: string, input: Record<string, unknown>, label = name(kind)): Promise<Saved> => ({ id: idOf(ok(await d.call(tool, input), `${place} saving a ${kind} template`), tool), name: label });
  const whatsapp = await connectPage(h, place, 'whatsapp');
  const ads = h.fakes.marketing.ads.code({ accounts: 1 });
  const adAccount = ok<{ adAccount: { id: string } }>(await d.call('ad-accounts.connect', { network: 'fake-ads', code: ads.code }), `${place} connecting an ad account`).adAccount.id;
  const campaign = idOf(ok(await d.call('ad-campaigns.create', { adAccountId: adAccount, name: `${place} check-up ${tag}`, objective: 'leads', budget: { kind: 'daily', amountMicros: 20_000_000 } }), `${place} drafting an Ad campaign`), 'ad-campaigns.create');
  const waName = `${place.toLowerCase()}_spring_whatsapp_${tag}`;
  return {
    email: await one('email', 'email-templates.create', { name: name('email'), subject: `Spring offer from ${place}`, document: DOC }),
    social: await one('social', 'campaign-templates.create', { name: name('social'), definition: { text: 'Spring tune-ups are 10% off this week.' } }),
    ad: await one('ad', 'ad-templates.create', { adCampaignId: campaign, name: name('ad'), category: AD_CATEGORY }),
    whatsapp: await one('whatsapp', 'whatsapp-templates.create', { channelAccountId: whatsapp.id, name: waName, category: 'marketing', body: 'Hi {{1}}, spring tune-ups are 10% off.', variables: [{ name: '1', sample: 'Ada' }], submit: false }, waName),
    snippet: await one('snippet', 'conversations.snippets.create', { name: name('snippet'), body: 'Hi {{contact.first_name|there}}, we open at 9am.', folder: SNIPPET_FOLDER }),
    document: await one('document', 'payments.documents.templates.create', { title: name('document'), body: DOC_BODY }),
    project: await one('project', 'projects.templates.create', { name: name('project'), definition: projectDefinition('Spring kick-off') }),
    certificate: await one('certificate', 'memberships.certificates.templates.update', { name: name('certificate'), title: 'Spring course', body: 'This certifies that {{ contact.first_name }} finished the spring course.' }),
    invoice: await one('invoice', 'payments.invoice-templates.create', { type: 'invoice', name: name('invoice'), lines: [{ description: 'Spring tune-up', unitAmount: dollars(120), quantity: 1 }], dueDays: 14 }),
    estimate: await one('estimate', 'payments.invoice-templates.create', { type: 'estimate', name: name('estimate'), lines: [{ description: 'Spring garden clearance', unitAmount: dollars(340), quantity: 1 }], expiryDays: 30 }),
  };
}

const Page = z.object({ cards: z.array(TemplateCard), nextCursor: z.string().nullable() }).strict();
export type Card = z.output<typeof TemplateCard>;

export async function cardsOf(d: Driver, type: TemplateType, extra: Record<string, unknown> = {}): Promise<Card[]> {
  const out = await d.call('templates.list', { type, ...extra });
  if (!out.ok) throw new Error(`templates.list ${type} ${JSON.stringify(extra)}: ${said(out)}`);
  const parsed = Page.safeParse(out.data);
  if (!parsed.success) throw new Error(`templates.list ${type} answered cards outside the contract: ${parsed.error.message}`);
  return parsed.data.cards;
}

export function direct(d: Driver, type: TemplateType, extra: Record<string, unknown> = {}): Promise<Outcome> {
  const list = TEMPLATE_LISTS[type];
  return d.call(list.tool, { ...extra, ...list.input });
}

const ids = (cards: readonly { id: string }[]): string[] => cards.map((c) => c.id);

export async function savedStayInTheirSubAccount(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  for (const [viewer, other] of [['Acme', 'Birch'], ['Birch', 'Acme']] as const) {
    const drivers: [string, Driver, Record<string, unknown>][] = [
      [`${viewer}`, inSub(h, viewer), {}],
      [`Account scope naming ${viewer}`, acct(h), { subAccountId: sub(h, viewer) }],
    ];
    for (const type of SAVED_TYPES) {
      const own = f.saved[viewer][type];
      const theirs = f.saved[other][type];
      for (const [label, d, extra] of drivers) {
        const cards = await cardsOf(d, type, extra);
        if (!ids(cards).includes(own.id)) broken.push(`${label}: templates.list ${type} lacks ${viewer}'s own template`);
        if (cards.some((c) => c.id === theirs.id || c.name === theirs.name)) broken.push(`${label}: templates.list ${type} shows ${other}'s template`);
        if (label !== viewer) continue;
        const raw = await direct(d, type);
        if (!raw.ok) broken.push(`${label}: ${TEMPLATE_LISTS[type].tool} refused: ${said(raw)}`);
        else if (JSON.stringify(raw.data).includes(theirs.id) || JSON.stringify(raw.data).includes(theirs.name)) broken.push(`${label}: ${TEMPLATE_LISTS[type].tool} shows ${other}'s template`);
      }
    }
    for (const type of ['social', 'project'] as const) {
      if (viewer === 'Birch' && ids(await cardsOf(inSub(h, 'Birch'), type)).includes(f.linked[type])) broken.push(`Birch: templates.list ${type} shows Acme's linked copy`);
    }
  }
  const kestrel: [string, Driver][] = [
    ['Kestrel', inSub(h, 'Kestrel', KESTREL)],
    ["Kestrel's Account scope", acct(h, KESTREL)],
  ];
  for (const [label, d] of kestrel) if (ids(await cardsOf(d, 'dashboard')).includes(f.dashboards.harbor)) broken.push(`${label}: templates.list dashboard shows Harbor's dashboard template`);
  for (const [label, d] of [['Acme', inSub(h, 'Acme')], ["Harbor's Account scope", acct(h)]] as const) {
    const shown = ids(await cardsOf(d, 'dashboard'));
    if (shown.includes(f.dashboards.kestrel)) broken.push(`${label}: templates.list dashboard shows Kestrel's dashboard template`);
    if (!shown.includes(f.dashboards.harbor)) broken.push(`${label}: templates.list dashboard lacks Harbor's own dashboard template`);
  }
  must(broken.length === 0, `saved templates crossed places:\n- ${broken.join('\n- ')}`);
}

async function scopedKey(h: Harness, rights: Record<string, string[]>): Promise<{ id: string; secret: string }> {
  const made = ok<{ key: { id: string }; secret: string }>(
    await acct(h).call('keys.create', { name: `Templates ${newId().slice(-6)}`, kind: 'scoped', subAccountIds: [sub(h, 'Acme')], rights }),
    'making a key scoped to Acme',
  );
  return { id: made.key.id, secret: made.secret };
}

export async function subAccountIdStaysInReach(h: Harness): Promise<void> {
  const f = await fixture(h);
  const key = await scopedKey(h, { email: ['view'] });
  const acme = sub(h, 'Acme');
  const refused: [string, Driver, string][] = [
    ['Lee at Account scope naming Acme', acct(h, 'Lee'), acme],
    ['Birch Admin at Account scope naming Acme', acct(h, 'Birch Admin'), acme],
    ['the Owner in Birch naming Acme', inSub(h, 'Birch'), acme],
    ["Kestrel's Owner naming Acme", acct(h, KESTREL), acme],
    ['the Owner naming a made-up Sub-account', acct(h), newId()],
    ['the Owner naming Kestrel', acct(h), sub(h, 'Kestrel')],
    ["a key scoped to Acme, in Acme, naming Birch", h.app(key, { subAccount: 'Acme' }).driver('rest'), sub(h, 'Birch')],
  ];
  const broken: string[] = [];
  for (const [label, d, subAccountId] of refused) {
    const out = await d.call('templates.list', { type: 'email', subAccountId });
    if (code(out) !== 'not_found') broken.push(`${label}: ${out.ok ? `ok ${JSON.stringify(out.data).slice(0, 200)}` : said(out)}`);
    else if (JSON.stringify(out).includes(f.saved.Acme.email.name)) broken.push(`${label}: the refusal names Acme's template`);
  }
  const lee = await cardsOf(acct(h, 'Lee'), 'email', { subAccountId: sub(h, 'Birch') });
  if (!ids(lee).includes(f.saved.Birch.email.id) || ids(lee).includes(f.saved.Acme.email.id)) broken.push(`Lee naming Birch did not answer Birch's templates alone: ${JSON.stringify(ids(lee))}`);
  const own = await cardsOf(inSub(h, 'Acme'), 'email', { subAccountId: acme });
  if (!ids(own).includes(f.saved.Acme.email.id)) broken.push('the Owner in Acme naming Acme itself lacks its template');
  must(broken.length === 0, `subAccountId reached past the caller:\n- ${broken.join('\n- ')}`);
}

const MARKETING_TYPES = ['social', 'ad', 'review-widget'] as const satisfies readonly TemplateType[];

export async function refusedTypesShowNothing(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const expectRefused = async (label: string, d: Driver, types: readonly TemplateType[]) => {
    for (const type of types) {
      const out = await d.call('templates.list', { type });
      const alone = await direct(d, type);
      if (out.ok) broken.push(`${label}: templates.list ${type} answered ${JSON.stringify(out.data).slice(0, 160)}`);
      else if (alone.ok || out.error.code !== alone.error.code || out.error.message !== alone.error.message) broken.push(`${label}: templates.list ${type} said ${said(out)}, its own list ${said(alone)}`);
      else if (JSON.stringify(out).includes(f.saved.Acme.social.id) || JSON.stringify(out).includes(f.saved.Acme.ad.id)) broken.push(`${label}: the refusal of ${type} carries data`);
    }
  };
  const expectEmail = async (label: string, d: Driver) => {
    const out = await d.call('templates.list', { type: 'email' });
    if (!out.ok || !JSON.stringify(out.data).includes(f.saved.Acme.email.id)) broken.push(`${label}: templates.list email: ${said(out)}`);
  };
  const noMarketing: Record<string, readonly RoleAction[]> = { email: ['view'], conversations: ['view'], contacts: ['view'] };
  await asRole(h, 'Sam', noMarketing, async () => {
    const sam = inSub(h, 'Acme', 'Sam');
    await expectRefused('a Role without Marketing or Reputation', sam, MARKETING_TYPES);
    await expectEmail('a Role without Marketing or Reputation', sam);
    const agent = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    await expectRefused("an assistant for that Role's User", agent, MARKETING_TYPES);
  });
  await asRole(h, 'Sam', { ...noMarketing, reputation: ['view'] }, async () => {
    const sam = inSub(h, 'Acme', 'Sam');
    await expectRefused('a Role with Reputation but not Marketing', sam, ['social', 'ad']);
    const widgets = await sam.call('templates.list', { type: 'review-widget' });
    if (!widgets.ok) broken.push(`a Role with Reputation: templates.list review-widget: ${said(widgets)}`);
  });
  const grant = h.assistant(OWNER, { subAccount: 'Acme', tools: ['templates.list', 'email-templates.list'] }).driver('mcp');
  await expectRefused('a Grant listing templates.list and email-templates.list only', grant, MARKETING_TYPES);
  await expectEmail('a Grant listing templates.list and email-templates.list only', grant);
  const key = h.app(await scopedKey(h, { email: ['view'] }), { subAccount: 'Acme' }).driver('rest');
  await expectRefused('a key with email view only', key, MARKETING_TYPES);
  await expectEmail('a key with email view only', key);
  must(broken.length === 0, `a type the caller may not read answered:\n- ${broken.join('\n- ')}`);
}

export async function linkedCopiesSayShared(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const look = async (label: string, d: Driver) => {
    for (const type of ['social', 'project'] as const) {
      const cards = await cardsOf(d, type);
      const copy = cards.find((c) => c.id === f.linked[type]);
      const own = cards.find((c) => c.id === f.saved.Acme[type].id);
      if (copy?.source !== 'shared-item') broken.push(`${label}: Acme's linked ${type} template shows as ${copy?.source ?? 'missing'}`);
      if (own?.source !== 'saved') broken.push(`${label}: Acme's own ${type} template shows as ${own?.source ?? 'missing'}`);
      const shared = await cardsOf(d, type, { source: 'shared-item' });
      if (!ids(shared).includes(f.linked[type]) || shared.some((c) => c.source !== 'shared-item')) broken.push(`${label}: source shared-item answered ${JSON.stringify(shared.map((c) => [c.name, c.source]))}`);
      if (ids(await cardsOf(d, type, { source: 'saved' })).includes(f.linked[type])) broken.push(`${label}: source saved answered the linked ${type} template`);
    }
  };
  await look('the Owner', inSub(h, 'Acme'));
  await look('a key with Marketing and Projects view', h.app(await scopedKey(h, { marketing: ['view'], projects: ['view'] }), { subAccount: 'Acme' }).driver('rest'));
  await look('an assistant listing the three lists', h.assistant(OWNER, { subAccount: 'Acme', tools: ['templates.list', 'campaign-templates.list', 'projects.templates.list'] }).driver('mcp'));
  await asRole(h, 'Sam', { marketing: ['view'], projects: ['view'] }, () => look('a Role with Marketing and Projects only', inSub(h, 'Acme', 'Sam')));
  must(broken.length === 0, `linked copies were marked wrongly:\n- ${broken.join('\n- ')}`);
}

const OLD_FIELDS: Record<string, (data: Record<string, unknown>) => string[]> = {
  'sites.templates.list': (d) => ids(d['templates'] as Saved[]),
  'email-templates.list': (d) => ids(d['templates'] as Saved[]),
  'campaign-templates.list': (d) => ids(d['templates'] as Saved[]),
  'ad-templates.list': (d) => ids(d['templates'] as Saved[]),
  'whatsapp-templates.list': (d) => ids(d['templates'] as Saved[]),
  'conversations.snippets.list': (d) => ids(d['snippets'] as Saved[]),
  'payments.documents.templates.list': (d) => [...ids(d['templates'] as Saved[]), ...ids(d['starters'] as Saved[])],
  'projects.templates.list': (d) => ids(d['templates'] as Saved[]),
  'payments.invoice-templates.list': (d) => ids(d['templates'] as Saved[]),
  'workflows.recipes.list': (d) => ids(d['recipes'] as Saved[]),
  'dashboard-templates.list': (d) => [...ids(d['templates'] as Saved[]), ...ids(d['builtIns'] as Saved[])],
  'review-widgets.templates.list': (d) => ids(d['templates'] as Saved[]),
  'memberships.certificates.templates.list': (d) => ids(d['templates'] as Saved[]),
  'custom-objects.templates.list': (d) => ids(d['templates'] as Saved[]),
  'snapshots.starters.list': (d) => ids(d['starters'] as Saved[]),
  'builder.starters.list': (d) => ids(d['starters'] as Saved[]),
};

const OLD_INPUTS: [string, Record<string, unknown>, (data: Record<string, unknown>, f: Fixture) => boolean][] = [
  ['sites.templates.list', { type: 'funnel', query: 'lead' }, (d) => (d['templates'] as { type: string }[]).length > 0 && (d['templates'] as { type: string }[]).every((t) => t.type === 'funnel')],
  ['conversations.snippets.list', { folder: SNIPPET_FOLDER }, (d, f) => ids(d['snippets'] as Saved[]).includes(f.saved.Acme.snippet.id)],
  ['ad-templates.list', { category: AD_CATEGORY }, (d, f) => ids(d['templates'] as Saved[]).includes(f.saved.Acme.ad.id) && Array.isArray(d['categories'])],
  ['campaign-templates.list', { query: 'Spring social' }, (d, f) => ids(d['templates'] as Saved[]).includes(f.saved.Acme.social.id)],
  ['builder.starters.list', { kind: 'print' }, (d) => (d['starters'] as { kind: string }[]).length > 0 && (d['starters'] as { kind: string }[]).every((s) => s.kind === 'print')],
  ['email-templates.list', { limit: 1 }, (d) => (d['templates'] as unknown[]).length === 1 && 'cursor' in d],
  ['review-widgets.templates.list', {}, (d) => typeof d['previewUrl'] === 'string' && typeof d['themes'] === 'object'],
];

export async function cardsKeepTheContract(h: Harness): Promise<void> {
  const f = await fixture(h);
  const d = inSub(h, 'Acme');
  const broken: string[] = [];
  for (const type of TEMPLATE_TYPES) {
    let cards: Card[];
    try {
      cards = await cardsOf(d, type);
    } catch (error) {
      broken.push(String(error));
      continue;
    }
    if (cards.some((c) => c.type !== type)) broken.push(`templates.list ${type} answered a card of type ${cards.find((c) => c.type !== type)?.type}`);
    if (new Set(ids(cards)).size !== cards.length) broken.push(`templates.list ${type} answered a card twice`);
    const tool = TEMPLATE_LISTS[type].tool;
    const raw = await direct(d, type);
    if (!raw.ok) {
      broken.push(`${tool}: ${said(raw)}`);
      continue;
    }
    const data = raw.data as Record<string, unknown>;
    const own = z.array(TemplateCard).safeParse(data['cards']);
    if (!own.success) {
      broken.push(`${tool} answered cards outside the contract`);
      continue;
    }
    const wrong = own.data.find((c) => c.type !== type);
    if (wrong) broken.push(`${tool} answers a card of type ${wrong.type}`);
    if (JSON.stringify(own.data) !== JSON.stringify(cards)) broken.push(`templates.list ${type} differs from ${tool}'s cards`);
    const old = OLD_FIELDS[tool]?.(data) ?? [];
    if (JSON.stringify([...old].sort()) !== JSON.stringify(ids(own.data).sort())) broken.push(`${tool}: its old fields name ${JSON.stringify(old)}, its cards ${JSON.stringify(ids(own.data))}`);
    if ((SAVED_TYPES as readonly string[]).includes(type)) {
      const mine = f.saved.Acme[type as SavedType];
      const card = cards.find((c) => c.id === mine.id);
      if (card?.source !== 'saved' || card.name !== mine.name) broken.push(`templates.list ${type}: Acme's saved template is ${JSON.stringify(card)}`);
    }
  }
  for (const [tool, input, holds] of OLD_INPUTS) {
    const out = await d.call(tool, input);
    if (!out.ok || !holds(out.data as Record<string, unknown>, f)) broken.push(`${tool} ${JSON.stringify(input)} as old callers send it: ${out.ok ? JSON.stringify(out.data).slice(0, 200) : said(out)}`);
  }
  must(broken.length === 0, `the card contract broke:\n- ${broken.join('\n- ')}`);
}

function wordOf(card: Card, tag: string): string {
  return card.name.split(/\s+/).filter((w) => w !== tag && /^[a-z]+$/i.test(w)).sort((a, b) => b.length - a.length)[0] ?? card.name;
}

export async function filtersAnswerTheirCards(h: Harness): Promise<void> {
  const f = await fixture(h);
  const d = inSub(h, 'Acme');
  const broken: string[] = [];
  for (const type of TEMPLATE_TYPES) {
    const all = await cardsOf(d, type);
    if (all.length === 0) continue;
    for (const source of ['built-in', 'saved', 'shared-item'] as const) {
      const got = ids(await cardsOf(d, type, { source }));
      const want = ids(all.filter((c) => c.source === source));
      if (JSON.stringify(got) !== JSON.stringify(want)) broken.push(`${type} source ${source}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    }
    for (const category of new Set(all.map((c) => c.category).filter((c): c is string => c !== null))) {
      const got = ids(await cardsOf(d, type, { category }));
      const want = ids(all.filter((c) => c.category?.toLowerCase() === category.toLowerCase()));
      if (JSON.stringify(got) !== JSON.stringify(want)) broken.push(`${type} category ${category}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    }
    if ((await cardsOf(d, type, { category: 'No such category' })).length > 0) broken.push(`${type}: a category no card has answered cards`);
    const word = wordOf(all[0] as Card, f.tag);
    const found = await cardsOf(d, type, { query: word });
    const stray = found.filter((c) => !cardMatches(c, { query: word }));
    if (stray.length > 0) broken.push(`${type} query ${word}: answered ${JSON.stringify(stray.map((c) => c.name))}, which do not hold it`);
    const missed = all.filter((c) => c.name.toLowerCase().includes(word.toLowerCase()) && !ids(found).includes(c.id));
    if (missed.length > 0) broken.push(`${type} query ${word}: left out ${JSON.stringify(missed.map((c) => c.name))}`);
  }
  must(broken.length === 0, `a filter answered the wrong cards:\n- ${broken.join('\n- ')}`);
}

export async function pagesHoldEachOnce(h: Harness, place = 'Cedar', count = 55): Promise<void> {
  const d = inSub(h, place);
  const tag = newId().slice(-8);
  const want: string[] = [];
  for (let i = 0; i < count; i++) want.push(idOf(ok(await d.call('email-templates.create', { name: `${place} note ${i} ${tag}`, subject: 'Hello', document: DOC }), `${place} saving email template ${i}`), 'email-templates.create'));
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const out = await d.call('templates.list', { type: 'email', ...(cursor === null ? {} : { cursor }) });
    must(out.ok, `paging ${place}'s email templates: ${said(out)}`);
    const page = Page.parse(out.data);
    seen.push(...ids(page.cards));
    cursor = page.nextCursor;
    pages++;
  } while (cursor !== null && pages < 10);
  const dupes = seen.filter((id, i) => seen.indexOf(id) !== i);
  const missing = want.filter((id) => !seen.includes(id));
  must(cursor === null, `paging ${place}'s email templates never ended (${pages} pages)`);
  must(dupes.length === 0 && missing.length === 0, `paging ${place}'s ${count} email templates over ${pages} pages: ${dupes.length} twice, ${missing.length} missing`);
  must(pages > 1, `paging ${place}'s ${count} email templates gave one page`);
}

export async function healthcareStarterCardsHidden(h: Harness): Promise<void> {
  const d = acct(h);
  const own = ok<{ cards: Card[] }>(await d.call('snapshots.starters.list', {}), 'listing starters');
  const through = await cardsOf(d, 'snapshot-starter');
  for (const [label, cards] of [['snapshots.starters.list', own.cards], ['templates.list', through]] as const) {
    must(!cards.some((c) => c.id === 'medical-clinic' || /health|medical|clinic/i.test(`${c.name} ${c.category ?? ''}`)), `a healthcare starter card is listed by ${label}: ${JSON.stringify(cards.map((c) => c.id))}`);
  }
}

export async function saysTheNextStep(h: Harness): Promise<void> {
  const tool = h.registry.get('templates.list');
  must(tool && /refused/i.test(tool.description) && /Admin|another type/i.test(tool.description), `templates.list's description does not say what to do when a type is refused: ${tool?.description}`);
  must(h.registry.search('email templates', 10, 'user').some((t) => t.name === 'templates.list' || t.name === 'email-templates.list'), 'searching the tools for "email templates" finds no template list');
  const missing = await acct(h).call('templates.list', { type: 'email' });
  must(!missing.ok && missing.error.code === 'invalid_input' && /subAccountId/.test(missing.error.next ?? '') && /clients\.list/.test(missing.error.next ?? ''), `email at Account scope with no subAccountId: ${said(missing)}`);
  const badType = await inSub(h, 'Acme').call('templates.list', { type: 'brochure' });
  must(!badType.ok && badType.error.code === 'invalid_input' && JSON.stringify(badType.error).includes('type'), `an unknown type: ${said(badType)}`);
  await asRole(h, 'Sam', { email: ['view'] }, async () => {
    const refused = await inSub(h, 'Acme', 'Sam').call('templates.list', { type: 'social' });
    must(!refused.ok && refused.error.code === 'forbidden' && /Marketing/.test(refused.error.message), `a refused social type does not name the right it needs: ${said(refused)}`);
  });
  const grant = await h.assistant(OWNER, { subAccount: 'Acme', tools: ['templates.list'] }).driver('mcp').call('templates.list', { type: 'email' });
  must(!grant.ok && grant.error.code === 'forbidden' && /email-templates\.list/.test(grant.error.message), `a Grant without email-templates.list does not name it: ${said(grant)}`);
}

interface Amount {
  amountMicros: number;
  currency: string;
}
interface TemplateOut {
  id: string;
  type: string;
  name: string;
  currency: string;
  lines: { priceId?: string; description?: string; quantity: number; unitAmount?: Amount }[];
  discount: { amount?: Amount | null } | null;
}
interface DraftOut {
  id: string;
  status: string;
  lines: { priceId: string | null; description: string; quantity: number; unitAmount: Amount; taxRateBps: number; tax: Amount; total: Amount }[];
  total: Amount;
}
interface Used {
  invoice: DraftOut | null;
  estimate: DraftOut | null;
}

async function contactIn(h: Harness, place: string, firstName: string, lastName: string): Promise<string> {
  return ok<{ id: string }>(await inSub(h, place).call('contacts.create', { firstName, lastName, email: `${firstName}.${lastName}.${newId().slice(-6)}@example.com`.toLowerCase() }), `adding ${firstName} ${lastName} in ${place}`).id;
}

async function productIn(h: Harness, place: string, name: string, units: number): Promise<{ id: string; priceId: string }> {
  const made = ok<{ id: string; prices: { id: string }[] }>(await inSub(h, place).call('payments.products.create', { name, prices: [{ amount: dollars(units) }] }), `adding ${name} in ${place}`);
  const priceId = made.prices[0]?.id;
  must(priceId, `${name} was made with no price`);
  return { id: made.id, priceId };
}

export async function useRepricesCatalogueLines(h: Harness, stops: 'product' | 'price' = 'product'): Promise<void> {
  const d = inSub(h, 'Acme');
  const tag = newId().slice(-6);
  const product = await productIn(h, 'Acme', `Boiler service ${tag}`, 40);
  const contactId = await contactIn(h, 'Acme', 'Henrietta', 'Lindqvist');
  const lines = [
    { priceId: product.priceId, quantity: 2 },
    { description: 'Call-out', unitAmount: dollars(25), quantity: 1 },
  ];
  const invoiceTemplate = ok<TemplateOut>(await d.call('payments.invoice-templates.create', { type: 'invoice', name: `Boiler visit ${tag}`, lines }), 'saving the invoice template');
  const estimateTemplate = ok<TemplateOut>(await d.call('payments.invoice-templates.create', { type: 'estimate', name: `Boiler quote ${tag}`, lines, expiryDays: 21 }), 'saving the estimate template');
  const broken: string[] = [];
  const taxOf = (draft: DraftOut | null): number => (draft?.lines ?? []).reduce((sum, l) => sum + l.tax.amountMicros, 0);
  const before = ok<Used>(await d.call('payments.invoice-templates.use', { id: invoiceTemplate.id, contactId }), 'starting an invoice before any tax').invoice;
  if (before?.total.amountMicros !== 105_000_000 || taxOf(before) !== 0) broken.push(`before any tax rate the invoice totals ${JSON.stringify(before?.total)} with ${taxOf(before) / 1e6} of tax, not 105 USD and none`);
  ok(await d.call('payments.taxes.create', { label: `Service tax ${tag}`, rateBps: 1000, productIds: [product.id] }), 'adding a 10% tax rate for the product');
  const shows = (what: string, draft: DraftOut | null): void => {
    if (!draft) {
      broken.push(`${what}: the template started none`);
      return;
    }
    const catalogue = draft.lines.find((l) => l.priceId === product.priceId);
    const typed = draft.lines.find((l) => l.description === 'Call-out');
    if (draft.status !== 'draft') broken.push(`${what}: it is ${draft.status}, not a draft`);
    if (catalogue?.unitAmount.amountMicros !== 40_000_000 || catalogue.quantity !== 2) broken.push(`${what}: its catalogue line is ${JSON.stringify(catalogue)}`);
    if (catalogue?.taxRateBps !== 1000 || catalogue.tax.amountMicros !== 8_000_000) broken.push(`${what}: its catalogue line was not taxed again (rate ${catalogue?.taxRateBps}, tax ${JSON.stringify(catalogue?.tax)}), a 10% rate having been added since the template was saved`);
    if (typed?.tax.amountMicros !== 0) broken.push(`${what}: its typed line bears tax ${JSON.stringify(typed?.tax)}`);
    if (taxOf(draft) !== 8_000_000 || draft.total.amountMicros !== 113_000_000 || draft.total.currency !== 'USD') broken.push(`${what}: it totals ${JSON.stringify(draft.total)} with ${taxOf(draft) / 1e6} of tax, not 113 USD with 8 USD of tax`);
  };
  shows('an invoice started after the tax rate', ok<Used>(await d.call('payments.invoice-templates.use', { id: invoiceTemplate.id, contactId }), 'starting an invoice').invoice);
  shows('an estimate started after the tax rate', ok<Used>(await d.call('payments.invoice-templates.use', { id: estimateTemplate.id, contactIds: [contactId] }), 'starting an estimate').estimate);
  if (stops === 'price') ok(await d.call('payments.products.update', { id: product.id, prices: [{ amount: dollars(55) }] }), 'replacing the price, so the first stops selling');
  else ok(await d.call('payments.products.delete', { id: product.id }), 'putting the product in the trash');
  const count = async () => (await h.pools.admin.query('SELECT 1 FROM payments.invoices WHERE contact_id = $1 UNION ALL SELECT 1 FROM payments.estimates WHERE recipients::text LIKE $2', [contactId, `%${contactId}%`])).rows.length;
  const had = await count();
  for (const [what, input] of [
    ['invoice', { id: invoiceTemplate.id, contactId }],
    ['estimate', { id: estimateTemplate.id, contactIds: [contactId] }],
  ] as const) {
    const out = await d.call('payments.invoice-templates.use', input);
    if (out.ok) broken.push(`the ${what} template started a draft at a price that is no longer sold: ${JSON.stringify((out.data as Used)[what]?.lines).slice(0, 200)}`);
    else if (out.error.code !== 'invalid_input' || !JSON.stringify(out.error).includes('lines.0')) broken.push(`the ${what} template, its price no longer sold, said ${said(out)}, not invalid_input naming lines.0`);
  }
  if ((await count()) !== had) broken.push(`a refused start left ${(await count()) - had} draft(s) behind`);
  must(broken.length === 0, `a template's draft was not priced again:\n- ${broken.join('\n- ')}`);
}

export async function templateToolsRefuseForeignIds(h: Harness): Promise<void> {
  const f = await fixture(h);
  const acme = inSub(h, 'Acme');
  const birch = inSub(h, 'Birch');
  const tag = newId().slice(-6);
  const theirs = f.saved.Birch;
  const mine = f.saved.Acme;
  const birchContact = await contactIn(h, 'Birch', 'Anselm', 'Kowalczyk');
  const acmeContact = await contactIn(h, 'Acme', 'Marguerite', 'Oyelaran');
  const birchProduct = await productIn(h, 'Birch', `Sauna hire ${tag}`, 60);
  const birchInvoice = ok<{ id: string }>(await birch.call('payments.invoices.create', { contactId: birchContact, lines: [{ description: 'Sauna hire', unitAmount: dollars(60), quantity: 1 }] }), "drafting Birch's invoice").id;
  const birchEstimate = ok<{ id: string }>(await birch.call('payments.estimates.create', { contactIds: [birchContact], lines: [{ description: 'Sauna refit', unitAmount: dollars(900), quantity: 1 }], expiresOn: new Date(h.clock.now() + 30 * 86_400_000).toISOString().slice(0, 10) }), "drafting Birch's estimate").id;
  const mcp = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
  const drafts = async () => (await h.pools.admin.query('SELECT 1 FROM payments.invoices UNION ALL SELECT 1 FROM payments.estimates')).rows.length;
  const templates = async () => (await h.pools.admin.query('SELECT 1 FROM payments.invoice_templates WHERE deleted_at IS NULL')).rows.length;
  const had = { drafts: await drafts(), templates: await templates() };
  const tries: [string, Outcome, 'not_found' | 'refused'][] = [
    ["reading Birch's invoice template", await acme.call('payments.invoice-templates.get', { id: theirs.invoice.id }), 'not_found'],
    ["reading Birch's estimate template over MCP", await mcp.call('payments.invoice-templates.get', { id: theirs.estimate.id }), 'not_found'],
    ["renaming Birch's invoice template", await acme.call('payments.invoice-templates.update', { id: theirs.invoice.id, name: `Taken ${tag}` }), 'not_found'],
    ["deleting Birch's estimate template", await acme.call('payments.invoice-templates.delete', { id: theirs.estimate.id }), 'not_found'],
    ["using Birch's invoice template for Acme's Contact", await acme.call('payments.invoice-templates.use', { id: theirs.invoice.id, contactId: acmeContact }), 'not_found'],
    ["using Birch's estimate template over MCP", await mcp.call('payments.invoice-templates.use', { id: theirs.estimate.id, contactIds: [acmeContact] }), 'not_found'],
    ["using Acme's invoice template for Birch's Contact", await acme.call('payments.invoice-templates.use', { id: mine.invoice.id, contactId: birchContact }), 'not_found'],
    ["using Acme's estimate template for Birch's Contact beside its own", await acme.call('payments.invoice-templates.use', { id: mine.estimate.id, contactIds: [acmeContact, birchContact] }), 'not_found'],
    ["a template with Birch's price in its lines", await acme.call('payments.invoice-templates.create', { type: 'invoice', name: `Borrowed price ${tag}`, lines: [{ priceId: birchProduct.priceId, quantity: 1 }] }), 'refused'],
    ["Acme's template changed to Birch's price", await acme.call('payments.invoice-templates.update', { id: mine.invoice.id, lines: [{ priceId: birchProduct.priceId, quantity: 1 }] }), 'refused'],
    ["saving Birch's invoice as a template", await acme.call('payments.invoice-templates.save', { name: `Borrowed invoice ${tag}`, invoiceId: birchInvoice }), 'not_found'],
    ["saving Birch's estimate as a template", await acme.call('payments.invoice-templates.save', { name: `Borrowed estimate ${tag}`, estimateId: birchEstimate }), 'not_found'],
  ];
  const broken: string[] = [];
  for (const [what, out, want] of tries) {
    if (out.ok) broken.push(`${what}: ok ${JSON.stringify(out.data).slice(0, 160)}`);
    else if (want === 'not_found' ? out.error.code !== 'not_found' : !['not_found', 'invalid_input'].includes(out.error.code)) broken.push(`${what}: ${said(out)}`);
    else if ([theirs.invoice.name, theirs.estimate.name, 'Sauna'].some((word) => JSON.stringify(out.error).includes(word))) broken.push(`${what}: the refusal tells of Birch's data: ${said(out)}`);
  }
  const after = { drafts: await drafts(), templates: await templates() };
  if (after.drafts !== had.drafts || after.templates !== had.templates) broken.push(`the refused calls left ${after.drafts - had.drafts} draft(s) and ${after.templates - had.templates} template(s) behind`);
  for (const [type, saved] of [
    ['invoice', theirs.invoice],
    ['estimate', theirs.estimate],
  ] as const) {
    const still = await birch.call('payments.invoice-templates.get', { id: saved.id });
    if (!still.ok || (still.data as TemplateOut).name !== saved.name) broken.push(`Birch's ${type} template after Acme's calls: ${still.ok ? JSON.stringify(still.data).slice(0, 160) : said(still)}`);
  }
  const own = ok<TemplateOut>(await acme.call('payments.invoice-templates.get', { id: mine.invoice.id }), "reading Acme's own template");
  const ownOverMcp = await mcp.call('payments.invoice-templates.get', { id: mine.estimate.id });
  if (!ownOverMcp.ok || (ownOverMcp.data as TemplateOut).name !== mine.estimate.name) broken.push(`Acme's own estimate template over MCP: ${ownOverMcp.ok ? JSON.stringify(ownOverMcp.data).slice(0, 160) : said(ownOverMcp)}`);
  if (own.lines.some((l) => l.priceId === birchProduct.priceId)) broken.push("Acme's template now holds Birch's price");
  must(broken.length === 0, `invoice templates took another Sub-account's ids:\n- ${broken.join('\n- ')}`);
}

export async function templateKeepsItsCurrency(h: Harness): Promise<void> {
  const d = inSub(h, 'Acme');
  const tag = newId().slice(-6);
  const contactId = await contactIn(h, 'Acme', 'Cordelia', 'Ashworth');
  const pounds = (units: number) => dollars(units, 'GBP');
  const broken: string[] = [];
  const made = ok<TemplateOut>(
    await d.call('payments.invoice-templates.create', {
      type: 'invoice',
      name: `London fitting ${tag}`,
      lines: [
        { description: 'Fitting', unitAmount: pounds(200), quantity: 1 },
        { description: 'Delivery', unitAmount: pounds(30), quantity: 1 },
      ],
      discount: { amount: pounds(20) },
    }),
    'saving a template in pounds',
  );
  const reads: [string, TemplateOut | undefined][] = [
    ['create', made],
    ['get', ok<TemplateOut>(await d.call('payments.invoice-templates.get', { id: made.id }), 'reading it')],
    ['list', ok<{ templates: TemplateOut[] }>(await d.call('payments.invoice-templates.list', { type: 'invoice', query: `London fitting ${tag}` }), 'listing it').templates.find((t) => t.id === made.id)],
  ];
  for (const [where, t] of reads) {
    if (!t) broken.push(`${where}: the template in pounds is not answered`);
    else if (t.currency !== 'GBP' || t.lines.some((l) => l.unitAmount?.currency !== 'GBP') || t.discount?.amount?.currency !== 'GBP') broken.push(`${where}: a template saved in pounds reads ${t.currency}, lines ${JSON.stringify(t.lines.map((l) => l.unitAmount))}, discount ${JSON.stringify(t.discount)}`);
  }
  const refusals: [string, Outcome][] = [
    ['a discount in dollars on it', await d.call('payments.invoice-templates.update', { id: made.id, discount: { amount: dollars(20) } })],
    [
      'lines of two currencies',
      await d.call('payments.invoice-templates.update', {
        id: made.id,
        lines: [
          { description: 'Fitting', unitAmount: pounds(200), quantity: 1 },
          { description: 'Delivery', unitAmount: dollars(30), quantity: 1 },
        ],
      }),
    ],
    ['a new template with a dollar discount on pound lines', await d.call('payments.invoice-templates.create', { type: 'invoice', name: `Mixed ${tag}`, lines: [{ description: 'Fitting', unitAmount: pounds(200), quantity: 1 }], discount: { amount: dollars(20) } })],
  ];
  for (const [what, out] of refusals) if (out.ok || out.error.code !== 'invalid_input') broken.push(`${what}: ${out.ok ? 'ok' : said(out)}`);
  const kept = ok<TemplateOut>(await d.call('payments.invoice-templates.get', { id: made.id }), 'reading it after the refusals');
  if (kept.currency !== 'GBP' || kept.lines.length !== 2 || kept.lines.some((l) => l.unitAmount?.currency !== 'GBP')) broken.push(`after refused changes the template reads ${kept.currency} with ${JSON.stringify(kept.lines.map((l) => l.unitAmount))}`);
  const used = await d.call('payments.invoice-templates.use', { id: made.id, contactId });
  if (!used.ok) broken.push(`using a pound template: ${said(used)}`);
  else {
    const invoice = (used.data as Used).invoice;
    if (!invoice || invoice.total.currency !== 'GBP' || invoice.lines.some((l) => l.unitAmount.currency !== 'GBP')) broken.push(`the invoice a pound template started has lines in ${JSON.stringify(invoice?.lines.map((l) => l.unitAmount.currency))}, total ${JSON.stringify(invoice?.total)}`);
    else if (invoice.total.amountMicros !== 210_000_000) broken.push(`the invoice a pound template started totals ${invoice.total.amountMicros / 1e6} GBP, not 230 less 20`);
  }
  const rows = (await h.pools.admin.query<{ currency: string; total: string }>('SELECT currency, total_micros::text AS total FROM payments.invoices WHERE contact_id = $1', [contactId])).rows;
  if (rows.length !== 1 || rows.some((r) => r.currency !== 'GBP')) broken.push(`a pound template left an invoice in ${rows.map((r) => `${Number(r.total) / 1e6} ${r.currency}`).join(', ')}`);
  must(broken.length === 0, `a template did not keep its currency:\n- ${broken.join('\n- ')}`);
}
