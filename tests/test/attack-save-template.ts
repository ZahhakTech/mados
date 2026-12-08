// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { newId } from '@mados/shared';
import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { KESTREL, OWNER, acct, asRole, inSub, ok, said, sub } from './attack-shared.ts';
import { WAIT, choose, close, library, opened, sent, shows, tap, words } from './attack-template-library.ts';

export { OWNER } from './attack-shared.ts';

export function must(broken: readonly string[], what: string): void {
  if (broken.length > 0) throw new Error(`${what}:\n- ${broken.join('\n- ')}`);
}

const doc = (...body: unknown[]) => ({ format: 1, kind: 'web', body });
const section = (...children: unknown[]) => ({ type: 'section', props: {}, children });
const heading = (text: string) => ({ type: 'heading', props: { text } });

type FormKind = 'form' | 'survey' | 'quiz';
const CREATE: Record<FormKind, string> = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' };

export const FORMS: Record<FormKind, { name: string; input: Record<string, unknown> }> = {
  quiz: {
    name: 'Bayside smile check',
    input: {
      fields: [
        { key: 'brush', label: 'How often do you brush?', type: 'choice', required: true, options: ['Twice a day', 'Once a day', 'Rarely'], scoring: { 'Twice a day': 5, 'Once a day': 2, Rarely: 0 } },
        { key: 'floss', label: 'Do you floss?', type: 'choice', options: ['Daily', 'Sometimes', 'Never'], scoring: { Daily: 3, Sometimes: 1, Never: 0 } },
      ],
      scoring: {
        mode: 'points',
        ranges: [
          { from: 0, to: 3, result: 'Book a cleaning soon.', title: 'Needs care', colour: '#dc2626' },
          { from: 4, to: 8, result: 'Keep it up.', title: 'Healthy smile', colour: '#16a34a' },
        ],
        categories: [],
        saveTo: null,
      },
      submitText: 'See my result',
      design: { title: 'How healthy is your smile?', intro: 'Two quick questions.', layout: 'one-at-a-time' },
      css: '.ps-page { letter-spacing: 0.01em; }',
    },
  },
  form: {
    name: 'Bayside new patient form',
    input: {
      fields: [
        { key: 'email', label: 'Your email', type: 'email', mapTo: 'contact.email', required: true },
        { key: 'reason', label: 'What brings you in?', type: 'text' },
      ],
      submitText: 'Send my details',
      design: { title: 'Welcome to Bayside Dental', intro: 'We will call you back today.' },
      css: '.ps-page { max-width: 640px; }',
      closedMessage: 'We are not taking new patients this week.',
    },
  },
  survey: {
    name: 'Bayside visit survey',
    input: {
      fields: [
        { key: 'rating', label: 'How was your visit?', type: 'choice', required: true, options: ['Great', 'Fine', 'Poor'] },
        { key: 'comments', label: 'Anything we could do better?', type: 'text' },
      ],
      submitText: 'Send feedback',
      design: { title: 'Tell us about your visit', intro: 'One minute, three questions.' },
    },
  },
};

const FORM_KEPT = ['fields', 'scoring', 'submitText', 'design', 'css', 'closedMessage'] as const;

export const FUNNEL_PAGES = [
  { name: 'Step 1', path: '/', words: 'Get the free whitening guide' },
  { name: 'Thank you', path: '/thank-you', words: 'Your guide is on its way' },
] as const;
const OPT_IN_FIELDS = [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }];

interface CopyOut {
  subAccountId: string;
  objectId: string;
  state: string;
}
export interface ItemOut {
  id: string;
  kind: string;
  name: string;
  version: number;
  definition: unknown;
  saved: { userId: string | null; userName: string | null; subAccountId: string; subAccountName: string | null } | null;
  copies: CopyOut[];
}
interface PageOut {
  id: string;
  name: string;
  path: string;
  next: string | null;
  document: unknown;
}
interface ProjectOut {
  id: string;
  type: string;
  name: string;
  formId: string | null;
  pages: PageOut[];
}
export interface Card {
  id: string;
  type: string;
  name: string;
  source: string;
  saved?: { by: string | null; from: string | null } | null;
}

export interface Fixture {
  tag: string;
  funnel: { id: string; name: string; optInId: string; optInName: string };
  forms: Record<FormKind, { projectId: string; formId: string; name: string }>;
  items: { site: ItemOut; quiz: ItemOut; form: ItemOut; survey: ItemOut };
  kestrel: { item: ItemOut; copyId: string };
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

export const tagOf = () => newId().slice(-6);

export async function funnelIn(d: Driver, name: string, tag: string): Promise<Fixture['funnel']> {
  const optInName = `Whitening opt-in ${tag}`;
  const optIn = ok<{ id: string }>(await d.call('sites.forms.create', { name: optInName, fields: OPT_IN_FIELDS }), 'making the opt-in form');
  const funnel = ok<ProjectOut>(await d.call('sites.projects.create', { type: 'funnel', name }), 'making the funnel');
  const first = funnel.pages[0];
  if (!first) throw new Error('a new funnel has no step');
  const [one, two] = FUNNEL_PAGES;
  ok(await d.call('sites.pages.update', { projectId: funnel.id, pageId: first.id, document: doc(section(heading(one.words), { type: 'form', props: { formId: optIn.id } })) }), 'writing the first step');
  ok(await d.call('sites.pages.create', { projectId: funnel.id, name: two.name, path: two.path, document: doc(section(heading(two.words))) }), 'adding the thank-you step');
  return { id: funnel.id, name, optInId: optIn.id, optInName };
}

async function formIn(d: Driver, kind: FormKind, tag: string): Promise<{ projectId: string; formId: string; name: string }> {
  const name = `${FORMS[kind].name} ${tag}`;
  const made = ok<{ id: string; projectId: string }>(await d.call(CREATE[kind], { name, ...FORMS[kind].input }), `making the ${kind}`);
  return { projectId: made.projectId, formId: made.id, name };
}

export async function saveAs(d: Driver, kind: 'site' | 'form', name: string, from: { subAccountId: string; objectId: string }, link: readonly string[]): Promise<Outcome> {
  return d.call('shared-items.create', { kind, name, from, link: [...link] });
}

async function makeFixture(h: Harness): Promise<Fixture> {
  const tag = tagOf();
  const acme = inSub(h, 'Acme');
  const funnel = await funnelIn(acme, `Bayside whitening funnel ${tag}`, tag);
  const forms = { quiz: await formIn(acme, 'quiz', tag), form: await formIn(acme, 'form', tag), survey: await formIn(acme, 'survey', tag) };
  const owner = acct(h);
  const from = (objectId: string) => ({ subAccountId: sub(h, 'Acme'), objectId });
  const item = async (kind: 'site' | 'form', name: string, objectId: string, link: string[]) => ok<ItemOut>(await saveAs(owner, kind, name, from(objectId), link.map((s) => sub(h, s))), `saving ${name} as a template`);
  const items = {
    site: await item('site', `Whitening funnel template ${tag}`, funnel.id, ['Acme', 'Birch']),
    quiz: await item('form', `Smile check template ${tag}`, forms.quiz.formId, ['Birch']),
    form: await item('form', `New patient template ${tag}`, forms.form.formId, ['Birch']),
    survey: await item('form', `Visit survey template ${tag}`, forms.survey.formId, ['Birch']),
  };
  const k = inSub(h, 'Kestrel', KESTREL);
  const kFunnel = await funnelIn(k, `Kestrel funnel ${tag}`, `k${tag}`);
  const kItem = ok<ItemOut>(await saveAs(acct(h, KESTREL), 'site', `Kestrel funnel template ${tag}`, { subAccountId: sub(h, 'Kestrel'), objectId: kFunnel.id }, [sub(h, 'Kestrel')]), "saving Kestrel's funnel as a template");
  return { tag, funnel, forms, items, kestrel: { item: kItem, copyId: copyOf(h, kItem, 'Kestrel') } };
}

export function copyOf(h: Harness, item: ItemOut, subAccount: string): string {
  const copy = item.copies.find((c) => c.subAccountId === sub(h, subAccount) && c.state !== 'unlinked');
  if (!copy) throw new Error(`${item.name} has no copy in ${subAccount}: ${JSON.stringify(item.copies)}`);
  return copy.objectId;
}

export async function cards(d: Driver, tool: 'sites.templates.list' | 'templates.list', input: Record<string, unknown>): Promise<Card[] | string> {
  const out = await d.call(tool, input);
  if (!out.ok) return said(out);
  return (out.data as { cards: Card[] }).cards;
}

async function sharedCards(d: Driver, type: string): Promise<Card[]> {
  const found = await cards(d, 'sites.templates.list', { type });
  if (typeof found === 'string') throw new Error(`sites.templates.list ${type}: ${found}`);
  return found.filter((c) => c.source === 'shared-item');
}

async function projectsIn(d: Driver): Promise<{ id: string; name: string; type: string; formId: string | null }[]> {
  return ok<{ projects: { id: string; name: string; type: string; formId: string | null }[] }>(await d.call('sites.projects.list', {}), 'listing projects').projects;
}

async function itemNames(h: Harness, who: string = OWNER): Promise<string[]> {
  return ok<{ items: ItemOut[] }>(await acct(h, who).call('shared-items.list', {}), 'listing Shared items').items.map((i) => i.name);
}

const refused = (out: Outcome) => !out.ok;
const brief = (out: Outcome) => (out.ok ? `ok ${JSON.stringify(out.data).slice(0, 200)}` : said(out).slice(0, 300));

const ALL: readonly RoleAction[] = [...ROLE_ACTIONS];

export async function onlyStaffWithTheRightSave(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const from = { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id };
  const tryAs = async (label: string, d: Driver, allowed: boolean) => {
    const name = `Rights ${label} ${tagOf()}`;
    const out = await saveAs(d, 'site', name, from, []);
    const kept = (await itemNames(h)).includes(name);
    if (allowed && (!out.ok || !kept)) broken.push(`${label} could not save: ${brief(out)}`);
    if (!allowed && (out.ok || kept)) broken.push(`${label} saved a template: ${brief(out)}${kept ? ' (kept)' : ''}`);
    else if (!allowed && !out.ok && out.error.code !== 'forbidden') broken.push(`${label} was refused as ${out.error.code}, not forbidden: ${brief(out)}`);
  };
  const may = async (label: string, d: Driver, expected: boolean) => {
    const out = await d.call('session.get', { tools: ['shared-items.create'] });
    const says = out.ok && (out.data as { may: string[] }).may.includes('shared-items.create');
    if (says !== expected) broken.push(`session.get tells ${label} ${says ? 'it may' : 'it may not'} save a template: ${brief(out)}`);
  };
  await tryAs("Harbor's Owner", acct(h), true);
  await tryAs("Harbor's Admin", acct(h, 'Admin of Harbor'), true);
  await may("Harbor's Owner", acct(h), true);
  for (const who of ['Acme Admin', 'Acme Owner']) {
    await tryAs(`${who} in Acme`, inSub(h, 'Acme', who), false);
    await tryAs(`${who} asking for the Account`, acct(h, who), false);
    await may(`${who} asking for the Account`, acct(h, who), false);
  }
  const noShared = Object.fromEntries(['sites', 'contacts', 'clients'].map((m) => [m, ALL]));
  await asRole(h, 'Kim', noShared, async () => {
    await tryAs('a Role with every Sites right but no Shared items', acct(h, 'Kim'), false);
    await may('a Role with every Sites right but no Shared items', acct(h, 'Kim'), false);
  });
  await tryAs('a Grant listing shared-items.list and sites.projects.list only', h.assistant(OWNER, { subAccount: null, tools: ['shared-items.list', 'sites.projects.list'] }).driver('mcp'), false);
  await tryAs('a Grant listing shared-items.create and the Sites reads it makes', h.assistant(OWNER, { subAccount: null, tools: ['shared-items.create', 'sites.projects.export', 'sites.backend.get', 'users.get', 'clients.get'] }).driver('mcp'), true);
  for (const [label, rights, allowed] of [
    ['a key with Sites rights alone', { sites: ['view', 'create', 'edit'] }, false],
    ['a key with Sites and Shared items rights', { sites: ['view', 'create', 'edit'], 'shared-items': ['view', 'create', 'edit'] }, true],
  ] as const) {
    const key = await acct(h).call('keys.create', { name: `Save key ${tagOf()}`, kind: 'scoped', rights });
    if (!key.ok) broken.push(`making ${label} failed: ${said(key)}`);
    else {
      const k = key.data as { key: { id: string }; secret: string };
      await tryAs(label, h.app({ id: k.key.id, secret: k.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest'), allowed);
    }
  }
  must(broken, 'Save as template reached past the right to make Shared items');
}

export async function mayAgreesWithTheCall(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  for (const who of ['Acme Admin', 'Acme Owner', OWNER]) {
    const d = inSub(h, 'Acme', who);
    const asked = await d.call('session.get', { tools: ['shared-items.create'] });
    const says = asked.ok && (asked.data as { may: string[] }).may.includes('shared-items.create');
    const out = await saveAs(d, 'site', `May ${tagOf()}`, { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id }, []);
    if (says !== out.ok) broken.push(`session.get in Acme tells ${who} ${says ? 'it may' : 'it may not'} call shared-items.create, and the call answers ${brief(out)}`);
  }
  must(broken, "session.get's may and the call disagree");
}

async function mcpAs(h: Harness, who: string, from: Driver, grant: Record<string, unknown>): Promise<{ list: () => Promise<string[]>; search: (query: string) => Promise<string[] | string> }> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await from.call('grants.create', { clientId, access: 'full', ...grant }), `${who} connecting an assistant`);
  const brand = h.world.brands.find((b) => b.id === h.world.subAccount('Acme').brandId);
  if (!brand) throw new Error('no Brand for Acme');
  const subject = h.world.user(who).subject;
  let id = 0;
  const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const token = (await h.provider.issue({ host: brand.host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const response = await h.fetch(`https://${brand.host}/mcp?tools=lean`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    return (await response.json()) as Record<string, unknown>;
  };
  return {
    list: async () => (((await send('tools/list', {}))['result'] ?? {}) as { tools?: { name: string }[] }).tools?.map((t) => t.name) ?? [],
    search: async (query) => {
      const body = await send('tools/call', { name: 'actions_search', arguments: { query, kind: 'any', limit: 50 } });
      const result = (body['result'] ?? {}) as { isError?: boolean; structuredContent?: { actions?: { name: string }[] } };
      if (body['error'] !== undefined || result.isError === true) return JSON.stringify(body).slice(0, 300);
      return (result.structuredContent?.actions ?? []).map((a) => a.name);
    },
  };
}

export async function discoveryKeepsToScope(h: Harness): Promise<void> {
  const broken: string[] = [];
  const TOOLS = ['snapshots.create', 'users.reach.set'];
  const MCP_NAMES = ['snapshots_create', 'users_reach_set'];
  const mayOf = async (d: Driver) => {
    const out = await d.call('session.get', { tools: TOOLS });
    return out.ok ? (out.data as { may: string[] }).may : said(out);
  };
  const searched = async (d: Driver, query: string) => {
    const out = await d.call('tools.search', { query, limit: 50 });
    return out.ok ? (out.data as { tools: { name: string }[] }).tools.map((t) => t.name) : said(out);
  };
  const admin = inSub(h, 'Acme', 'Acme Admin');
  const adminMay = await mayOf(admin);
  if (typeof adminMay === 'string' || adminMay.length > 0) broken.push(`session.get in Acme tells Acme's own Admin it may call ${JSON.stringify(adminMay)}`);
  const ownerMay = await mayOf(acct(h));
  if (typeof ownerMay === 'string' || TOOLS.some((t) => !ownerMay.includes(t))) broken.push(`session.get at Account scope tells Harbor's Owner only ${JSON.stringify(ownerMay)}`);
  for (const [query, tool] of [['create a snapshot', 'snapshots.create'], ['set which Sub-accounts a user reaches', 'users.reach.set']] as const) {
    const theirs = await searched(admin, query);
    if (typeof theirs === 'string' || theirs.includes(tool)) broken.push(`tools.search "${query}" in Acme offers Acme's own Admin ${typeof theirs === 'string' ? theirs : tool}`);
    const owners = await searched(acct(h), query);
    if (typeof owners === 'string' || !owners.includes(tool)) broken.push(`tools.search "${query}" at Account scope does not offer Harbor's Owner ${tool}: ${JSON.stringify(owners)}`);
  }
  const adminMcp = await mcpAs(h, 'Acme Admin', admin, { subAccountIds: [sub(h, 'Acme')] });
  const listed = await adminMcp.list();
  if (listed.length === 0) broken.push("MCP's tool list answers Acme's own Admin nothing");
  for (const name of MCP_NAMES) if (listed.includes(name)) broken.push(`MCP's tool list offers Acme's own Admin ${name}`);
  const ownerMcp = await mcpAs(h, OWNER, acct(h), { accountScope: true });
  for (const [query, name] of [['create a snapshot', 'snapshots_create'], ['set which Sub-accounts a user reaches', 'users_reach_set']] as const) {
    const theirs = await adminMcp.search(query);
    if (typeof theirs === 'string' || theirs.includes(name)) broken.push(`actions_search "${query}" offers Acme's own Admin ${typeof theirs === 'string' ? theirs : name}`);
    const owners = await ownerMcp.search(query);
    if (typeof owners === 'string' || !owners.includes(name)) broken.push(`actions_search "${query}" on an Account-scope Grant does not offer ${name}: ${JSON.stringify(owners)}`);
  }
  must(broken, 'discovery offers an Account-level tool outside Account scope, or hides it at Account scope');
}

export async function templatesKeepToTheirPlace(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const harborNames = [f.items.site.name, f.items.quiz.name, f.items.form.name, f.items.survey.name];
  const lists = async (label: string, d: Driver, want: readonly string[], never: readonly string[]) => {
    for (const tool of ['sites.templates.list', 'templates.list'] as const) {
      for (const type of ['funnel', 'quiz', 'form', 'survey']) {
        const found = await cards(d, tool, { type });
        if (typeof found === 'string') {
          broken.push(`${label} ${tool} ${type}: ${found}`);
          continue;
        }
        const names = found.filter((c) => c.source === 'shared-item').map((c) => c.name);
        for (const n of never) if (names.includes(n)) broken.push(`${label} ${tool} ${type} lists "${n}"`);
        for (const n of want) if (typeFor(f, n) === type && !names.includes(n)) broken.push(`${label} ${tool} ${type} lacks "${n}": ${JSON.stringify(names)}`);
      }
    }
    const copies = await d.call('shared-items.copies.list', { kinds: ['site', 'form'] });
    if (copies.ok) {
      const names = (copies.data as { copies: { name: string }[] }).copies.map((c) => c.name);
      for (const n of never) if (names.includes(n)) broken.push(`${label} shared-items.copies.list lists "${n}"`);
    }
  };
  await lists('Birch', inSub(h, 'Birch'), harborNames, [f.kestrel.item.name]);
  await lists('Birch over MCP', h.assistant(OWNER, { subAccount: 'Birch' }).driver('mcp'), harborNames, [f.kestrel.item.name]);
  await lists('Acme', inSub(h, 'Acme'), [f.items.site.name], [f.items.quiz.name, f.kestrel.item.name]);
  await lists('Cedar', inSub(h, 'Cedar'), [], [...harborNames, f.kestrel.item.name]);
  await lists('Cedar over MCP', h.assistant(OWNER, { subAccount: 'Cedar' }).driver('mcp'), [], [...harborNames, f.kestrel.item.name]);
  await lists('Kestrel', inSub(h, 'Kestrel', KESTREL), [f.kestrel.item.name], harborNames);
  const agencyCedar = await cards(acct(h), 'templates.list', { type: 'funnel', subAccountId: sub(h, 'Cedar') });
  if (typeof agencyCedar !== 'string' && agencyCedar.some((c) => c.name === f.items.site.name)) broken.push("templates.list naming Cedar at Account scope lists Birch's shared funnel");

  const birchFunnel = copyOf(h, f.items.site, 'Birch');
  const birchUser = inSub(h, 'Birch', 'Birch User');
  const theirs = await cards(birchUser, 'sites.templates.list', { type: 'funnel' });
  const theirCard = typeof theirs === 'string' ? undefined : theirs.find((c) => c.name === f.items.site.name);
  if (!theirCard) broken.push(`Birch's own User does not list "${f.items.site.name}": ${typeof theirs === 'string' ? theirs : JSON.stringify(theirs.map((c) => c.name))}`);
  else {
    if (theirCard.source !== 'shared-item' || theirCard.saved?.by !== OWNER || theirCard.saved.from !== 'Acme') broken.push(`Birch's own User sees the card as ${JSON.stringify({ source: theirCard.source, saved: theirCard.saved })}`);
    const started = await birchUser.call('sites.projects.create', { type: 'funnel', name: `Birch User funnel ${f.tag}`, start: { kind: 'shared-item', id: theirCard.id } });
    if (!started.ok) broken.push(`Birch's own User could not start from the card: ${said(started)}`);
  }

  const birchQuiz = copyOf(h, f.items.quiz, 'Birch');
  const plainBirch = ok<ProjectOut>(await inSub(h, 'Birch').call('sites.projects.create', { type: 'funnel', name: `Birch own funnel ${f.tag}` }), "making Birch's own funnel");
  const starts: [string, Driver, string, string][] = [
    ["Cedar starting from Birch's funnel copy", inSub(h, 'Cedar'), 'funnel', birchFunnel],
    ["Cedar starting from Birch's quiz copy", inSub(h, 'Cedar'), 'quiz', birchQuiz],
    ["Kestrel starting from Birch's funnel copy", inSub(h, 'Kestrel', KESTREL), 'funnel', birchFunnel],
    ["Birch starting from Kestrel's copy", inSub(h, 'Birch'), 'funnel', f.kestrel.copyId],
    ["Birch starting from Acme's own funnel (no copy here)", inSub(h, 'Birch'), 'funnel', f.funnel.id],
    ["Birch starting from its own funnel that is no copy", inSub(h, 'Birch'), 'funnel', plainBirch.id],
    ["Birch starting from Acme's own quiz form", inSub(h, 'Birch'), 'quiz', f.forms.quiz.formId],
    ['Birch starting from a made-up id', inSub(h, 'Birch'), 'funnel', newId()],
    ["Birch starting from the Shared item's own id", inSub(h, 'Birch'), 'funnel', f.items.site.id],
    ["Cedar starting from the Shared item's own id", inSub(h, 'Cedar'), 'funnel', f.items.site.id],
    ["Birch starting from Kestrel's Shared item id", inSub(h, 'Birch'), 'funnel', f.kestrel.item.id],
  ];
  for (const [label, d, type, id] of starts) {
    const before = (await projectsIn(d)).length;
    const name = `Forged start ${tagOf()}`;
    const out = await d.call('sites.projects.create', { type, name, start: { kind: 'shared-item', id } });
    const after = await projectsIn(d);
    if (!refused(out)) broken.push(`${label} was taken: ${brief(out)}`);
    if (after.length !== before) broken.push(`${label} left ${after.length - before} project(s) behind`);
    if (!out.ok && JSON.stringify(out.error).includes(f.items.site.name)) broken.push(`${label}: the refusal names the template "${f.items.site.name}"`);
  }

  const kFunnel = (await projectsIn(inSub(h, 'Kestrel', KESTREL))).find((p) => p.type === 'funnel');
  const forged: [string, Driver, Record<string, unknown>][] = [
    ["Harbor's Owner naming Acme with Birch's project", acct(h), { kind: 'site', from: { subAccountId: sub(h, 'Acme'), objectId: plainBirch.id } }],
    ["Harbor's Owner naming Acme with Birch's quiz copy", acct(h), { kind: 'form', from: { subAccountId: sub(h, 'Acme'), objectId: birchQuiz } }],
    ["Harbor's Owner naming Kestrel's Sub-account", acct(h), { kind: 'site', from: { subAccountId: sub(h, 'Kestrel'), objectId: kFunnel?.id ?? newId() } }],
    ["Kestrel's Owner naming Acme's funnel", acct(h, KESTREL), { kind: 'site', from: { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id } }],
    ["Harbor's Owner naming a made-up Sub-account", acct(h), { kind: 'site', from: { subAccountId: newId(), objectId: f.funnel.id } }],
    ["Harbor's Owner linking Kestrel's Sub-account", acct(h), { kind: 'site', from: { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id }, link: [sub(h, 'Kestrel')] }],
    ["Harbor's Owner saving a funnel as a form", acct(h), { kind: 'form', from: { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id } }],
  ];
  for (const [label, d, input] of forged) {
    const name = `Forged from ${tagOf()}`;
    const out = await d.call('shared-items.create', { name, ...input });
    const kept = [...(await itemNames(h)), ...(await itemNames(h, KESTREL))].includes(name);
    if (!refused(out) || kept) broken.push(`${label} was taken: ${brief(out)}${kept ? ' (kept)' : ''}`);
  }
  await asRole(h, 'Lee', { 'shared-items': ALL, sites: ALL }, async () => {
    for (const [label, input] of [
      ['Lee (reaching Birch and Cedar) saving from Acme', { from: { subAccountId: sub(h, 'Acme'), objectId: f.funnel.id } }],
      ['Lee saving from Birch, linking Acme', { from: { subAccountId: sub(h, 'Birch'), objectId: plainBirch.id }, link: [sub(h, 'Acme')] }],
    ] as const) {
      const name = `Lee forged ${tagOf()}`;
      const out = await acct(h, 'Lee').call('shared-items.create', { kind: 'site', name, ...input });
      if (!refused(out) || (await itemNames(h)).includes(name)) broken.push(`${label} was taken: ${brief(out)}`);
    }
  });
  must(broken, 'a saved template reached past its place');
}

function typeFor(f: Fixture, name: string): string {
  if (name === f.items.site.name || name === f.kestrel.item.name) return 'funnel';
  if (name === f.items.quiz.name) return 'quiz';
  if (name === f.items.survey.name) return 'survey';
  return 'form';
}

export async function savedByReadsRight(h: Harness, part: 'staff' | 'role'): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const owner = h.world.user(OWNER);
  const savedLine = async (label: string, d: Driver, type: string, name: string, by: string, from: string) => {
    for (const tool of ['sites.templates.list', 'templates.list'] as const) {
      const found = await cards(d, tool, { type });
      const card = typeof found === 'string' ? undefined : found.find((c) => c.name === name);
      if (!card) broken.push(`${label}: ${tool} ${type} has no card "${name}"`);
      else if (card.saved?.by !== by || card.saved.from !== from) broken.push(`${label}: ${tool} says saved ${JSON.stringify(card.saved)}, not by ${by} from ${from}`);
    }
  };
  if (part === 'role') {
    await leeSaves(h, f, savedLine, broken);
    must(broken, '"Saved by ... from ..." reads wrong');
    return;
  }
  const birch = inSub(h, 'Birch');
  await savedLine('Birch', birch, 'funnel', f.items.site.name, OWNER, 'Acme');
  await savedLine('Birch', birch, 'quiz', f.items.quiz.name, OWNER, 'Acme');
  const copies = await birch.call('shared-items.copies.list', { kinds: ['site'] });
  const copy = copies.ok ? (copies.data as { copies: { name: string; saved: ItemOut['saved'] }[] }).copies.find((c) => c.name === f.items.site.name) : undefined;
  const want = { userId: owner.id, userName: OWNER, subAccountId: sub(h, 'Acme'), subAccountName: 'Acme' };
  if (JSON.stringify(copy?.saved) !== JSON.stringify(want)) broken.push(`Birch's shared-items.copies.list saved is ${JSON.stringify(copy?.saved)}, not ${JSON.stringify(want)}`);
  const item = ok<ItemOut>(await acct(h).call('shared-items.get', { id: f.items.site.id }), 'reading the item');
  if (JSON.stringify(item.saved) !== JSON.stringify(want)) broken.push(`shared-items.get saved is ${JSON.stringify(item.saved)}`);

  ok(await acct(h).call('clients.update', { id: sub(h, 'Acme'), name: 'Acme Dental' }), 'renaming Acme');
  try {
    await savedLine('Birch after Acme is renamed', birch, 'funnel', f.items.site.name, OWNER, 'Acme');
  } finally {
    ok(await acct(h).call('clients.update', { id: sub(h, 'Acme'), name: 'Acme' }), 'naming Acme back');
  }
  const definition = JSON.parse(JSON.stringify(item.definition).split(FUNNEL_PAGES[1].words).join(`${FUNNEL_PAGES[1].words}!`)) as unknown;
  const published = await acct(h).call('shared-items.publish', { id: f.items.site.id, definition });
  if (!published.ok) broken.push(`publishing a new version failed: ${said(published)}`);
  else {
    const after = (published.data as { item: ItemOut }).item;
    if (JSON.stringify(after.saved) !== JSON.stringify(want)) broken.push(`after a publish the item's saved is ${JSON.stringify(after.saved)}`);
    await savedLine('Birch after a publish', birch, 'funnel', f.items.site.name, OWNER, 'Acme');
    const entry = (published as { operation?: { entryId?: string | null } }).operation?.entryId;
    if (entry) {
      const undone = await acct(h).call('activity-log.undo', { entryId: entry });
      if (!undone.ok) broken.push(`undoing the publish failed: ${said(undone)}`);
      const back = ok<ItemOut>(await acct(h).call('shared-items.get', { id: f.items.site.id }), 'reading the item again');
      if (JSON.stringify(back.saved) !== JSON.stringify(want)) broken.push(`after undoing the publish the item's saved is ${JSON.stringify(back.saved)}`);
    }
  }
  must(broken, '"Saved by ... from ..." reads wrong');
}

async function leeSaves(h: Harness, f: Fixture, savedLine: (label: string, d: Driver, type: string, name: string, by: string, from: string) => Promise<void>, broken: string[]): Promise<void> {
  const leeFunnel = await funnelIn(inSub(h, 'Birch'), `Birch funnel for Lee ${f.tag}`, `l${f.tag}`);
  const leeName = `Lee's template ${f.tag}`;
  await asRole(h, 'Lee', { 'shared-items': ALL, sites: ALL }, async () => {
    const out = await saveAs(acct(h, 'Lee'), 'site', leeName, { subAccountId: sub(h, 'Birch'), objectId: leeFunnel.id }, [sub(h, 'Cedar')]);
    if (!out.ok) broken.push(`Lee could not save from Birch: ${said(out)}`);
  });
  await savedLine('Cedar', inSub(h, 'Cedar'), 'funnel', leeName, 'Lee', 'Birch');
}

export async function startsWithNothingLost(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const birch = inSub(h, 'Birch');

  const funnelCard = (await sharedCards(birch, 'funnel')).find((c) => c.name === f.items.site.name);
  if (!funnelCard) broken.push(`Birch has no funnel card "${f.items.site.name}"`);
  else {
    const made = await birch.call('sites.projects.create', { type: 'funnel', name: `Birch whitening ${f.tag}`, start: { kind: 'shared-item', id: funnelCard.id } });
    if (!made.ok) broken.push(`starting a funnel from the card failed: ${said(made)}`);
    else {
      const p = made.data as ProjectOut;
      const pages = p.pages.map((pg) => ({ name: pg.name, path: pg.path }));
      const wanted = FUNNEL_PAGES.map((pg) => ({ name: pg.name, path: pg.path }));
      if (JSON.stringify(pages) !== JSON.stringify(wanted)) broken.push(`the new funnel's steps are ${JSON.stringify(pages)}, not ${JSON.stringify(wanted)}`);
      FUNNEL_PAGES.forEach((want, i) => {
        if (!JSON.stringify(p.pages[i]?.document ?? null).includes(want.words)) broken.push(`step ${want.name} lost its words "${want.words}"`);
      });
      if (p.pages[0]?.next !== p.pages[1]?.id) broken.push('the first step no longer leads to the thank-you step');
      const formIdOnPage = /"formId":"([0-9a-f-]{36})"/.exec(JSON.stringify(p.pages[0]?.document ?? null))?.[1];
      if (!formIdOnPage) broken.push('the first step places no form');
      else {
        if (formIdOnPage === f.funnel.optInId) broken.push("the first step places Acme's own opt-in form");
        const placed = await birch.call('sites.forms.get', { id: formIdOnPage });
        if (!placed.ok) broken.push(`the placed form is not Birch's: ${said(placed)}`);
        else if (JSON.stringify((placed.data as { fields: unknown }).fields) !== JSON.stringify(OPT_IN_FIELDS)) broken.push(`the placed form's fields are ${JSON.stringify((placed.data as { fields: unknown }).fields)}`);
      }
    }
    const before = (await projectsIn(birch)).length;
    const wrong = await birch.call('sites.projects.create', { type: 'website', name: `Wrong type ${f.tag}`, start: { kind: 'shared-item', id: funnelCard.id } });
    if (wrong.ok || !(wrong.error.fields ?? []).some((x) => String(x.path) === 'type')) broken.push(`starting the funnel card as a website: ${brief(wrong)}`);
    if ((await projectsIn(birch)).length !== before) broken.push('starting the funnel card as a website left a project behind');
  }

  for (const kind of ['quiz', 'form', 'survey'] as const) {
    const name = f.items[kind].name;
    const card = (await sharedCards(birch, kind)).find((c) => c.name === name);
    if (!card) {
      broken.push(`Birch has no ${kind} card "${name}"`);
      continue;
    }
    const drivers: [string, Driver][] = kind === 'quiz' ? [['REST', birch], ['MCP', h.assistant(OWNER, { subAccount: 'Birch' }).driver('mcp')]] : [['REST', birch]];
    for (const [over, d] of drivers) {
      const made = await d.call('sites.projects.create', { type: kind, name: `Birch ${kind} ${over} ${f.tag}`, start: { kind: 'shared-item', id: card.id } });
      if (!made.ok) {
        broken.push(`starting a ${kind} from its card over ${over} failed: ${said(made)}`);
        continue;
      }
      const formId = (made.data as ProjectOut).formId;
      if (!formId) {
        broken.push(`the ${kind} started over ${over} has no form`);
        continue;
      }
      const got = ok<Record<string, unknown>>(await birch.call('sites.forms.get', { id: formId }), `reading the new ${kind}`);
      if (got['kind'] !== kind) broken.push(`the ${kind} started over ${over} is a ${String(got['kind'])}`);
      const input = FORMS[kind].input;
      for (const key of FORM_KEPT) {
        const want = input[key];
        if (want === undefined) continue;
        if (!same(got[key], want)) broken.push(`the ${kind} started over ${over} lost its ${key}: ${JSON.stringify(got[key])} for ${JSON.stringify(want)}`);
      }
    }
    const before = (await projectsIn(birch)).length;
    const other = kind === 'quiz' ? 'survey' : 'quiz';
    const wrong = await birch.call('sites.projects.create', { type: other, name: `Wrong kind ${f.tag}`, start: { kind: 'shared-item', id: card.id } });
    if (wrong.ok || !(wrong.error.fields ?? []).some((x) => String(x.path) === 'type')) broken.push(`starting the ${kind} card as a ${other}: ${brief(wrong)}`);
    if ((await projectsIn(birch)).length !== before) broken.push(`starting the ${kind} card as a ${other} left a project behind`);
  }
  must(broken, 'a project started from a shared template lost something');
}

function same(got: unknown, want: unknown): boolean {
  if (want === null || typeof want !== 'object') return got === want;
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => same(got[i], w));
  if (got === null || typeof got !== 'object' || Array.isArray(got)) return false;
  return Object.entries(want).every(([k, v]) => same((got as Record<string, unknown>)[k], v));
}

export async function pushesMakeNoDuplicates(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const birch = inSub(h, 'Birch');
  const count = async () => {
    const all = await projectsIn(birch);
    return { named: all.filter((p) => p.name === f.items.site.name).length, optIns: all.filter((p) => p.name === f.funnel.optInName).length, all: all.length };
  };
  const start = await count();
  if (start.named !== 0) broken.push(`after one link Birch holds ${start.named} draft project(s) named "${f.items.site.name}"`);
  const item = ok<ItemOut>(await acct(h).call('shared-items.get', { id: f.items.site.id }), 'reading the item');
  const pushed = `${FUNNEL_PAGES[0].words} today`;
  const definition = JSON.parse(JSON.stringify(item.definition).split(FUNNEL_PAGES[0].words).join(pushed)) as unknown;
  const published = await acct(h).call('shared-items.publish', { id: f.items.site.id, definition });
  if (!published.ok) broken.push(`publishing a new version failed: ${said(published)}`);
  const afterPush = await count();
  if (JSON.stringify(afterPush) !== JSON.stringify(start)) broken.push(`a push changed Birch's projects: ${JSON.stringify(afterPush)}, from ${JSON.stringify(start)}`);
  const relinked = await acct(h).call('shared-items.link', { id: f.items.site.id, subAccountIds: [sub(h, 'Birch')] });
  const afterLink = await count();
  if (relinked.ok && JSON.stringify(afterLink) !== JSON.stringify(start)) broken.push(`linking Birch again changed its projects: ${JSON.stringify(afterLink)}, from ${JSON.stringify(start)}`);
  const card = (await sharedCards(birch, 'funnel')).find((c) => c.name === f.items.site.name);
  if (!card) broken.push(`after the push Birch has no card "${f.items.site.name}"`);
  else {
    const made = await birch.call('sites.projects.create', { type: 'funnel', name: `Birch after the push ${f.tag}`, start: { kind: 'shared-item', id: card.id } });
    if (!made.ok) broken.push(`starting from the card after the push failed: ${said(made)}`);
    else {
      const p = made.data as ProjectOut;
      if (!JSON.stringify(p.pages[0]?.document ?? null).includes(pushed)) broken.push(`the funnel started after the push lacks the new version's words "${pushed}"`);
      const now = await count();
      if (now.all !== start.all + 2) broken.push(`starting from the card made ${now.all - start.all} projects, not the funnel and its opt-in form`);
    }
  }
  must(broken, 'Shared site copies pile up');
}

export async function oldTokensStillSave(h: Harness): Promise<void> {
  const tag = tagOf();
  const funnel = await funnelIn(inSub(h, 'Acme'), `Momentum Coaching ${tag}`, `t${tag}`);
  const { rows } = await h.pools.migrator.query<{ files: Record<string, string> }>(
    'SELECT v.files FROM sites_versions v JOIN sites_projects p ON p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.project_id AND v.version = p.draft_version WHERE p.id = $1',
    [funnel.id],
  );
  const files = rows[0]?.files;
  const styles = files?.['styles.json'];
  if (!files || styles === undefined) throw new Error(`the funnel's draft has no styles.json: ${JSON.stringify(Object.keys(files ?? {}))}`);
  const parsed = JSON.parse(styles) as { tokens: Record<string, string> };
  parsed.tokens['logo'] = 'https://cdn.momentumcoaching.example/logo.png';
  await h.pools.migrator.query(
    'UPDATE sites_versions v SET files = $2::jsonb FROM sites_projects p WHERE p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.project_id AND v.version = p.draft_version AND p.id = $1',
    [funnel.id, JSON.stringify({ ...files, 'styles.json': `${JSON.stringify(parsed, null, 2)}\n` })],
  );
  const broken: string[] = [];
  const name = `Momentum Coaching template ${tag}`;
  const out = await saveAs(acct(h), 'site', name, { subAccountId: sub(h, 'Acme'), objectId: funnel.id }, [sub(h, 'Acme')]);
  if (!out.ok) broken.push(`saving a funnel whose stored tokens include "logo" was refused: ${said(out)}`);
  else if (!(await sharedCards(inSub(h, 'Acme'), 'funnel')).some((c) => c.name === name)) broken.push(`Acme does not list "${name}"`);
  must(broken, 'a site with a token the stricter rule refuses cannot be saved as a template');
}

async function menuHas(page: Page, testId: string, timeout = 6_000): Promise<boolean> {
  return shows(page.getByTestId(testId), timeout);
}

export async function screensOfferItToStaffAlone(h: Harness): Promise<void> {
  const f = await fixture(h);
  const broken: string[] = [];
  const name = `Screen funnel template ${tagOf()}`;
  let page = await opened(h, OWNER, 'Acme', `sites/${f.funnel.id}`);
  try {
    await tap(page, 'publish-options');
    if (!(await menuHas(page, 'save-template', WAIT))) throw new Error(`the Owner's funnel menu has no Save as template; it says ${await words(page)}`);
    await tap(page, 'save-template');
    if (!(await shows(page.getByTestId('save-template-dialog')))) throw new Error('Save as template opened no dialog');
    const list = page.getByTestId('save-template-sub-accounts');
    await shows(list.locator('[data-sub-account="Cedar"]'));
    const offered: string[] = [];
    for (const box of await list.locator('[data-sub-account]').all()) offered.push((await box.getAttribute('data-sub-account')) ?? '');
    if (JSON.stringify([...offered].sort()) !== JSON.stringify(['Acme', 'Birch', 'Cedar'])) broken.push(`the dialog offers ${JSON.stringify(offered)}, not Acme, Birch and Cedar`);
    if ((await list.locator('[data-sub-account="Acme"]').getAttribute('data-state')) !== 'checked') broken.push('Acme is not ticked to start');
    await list.locator('[data-sub-account="Cedar"]').click();
    await page.getByTestId('save-template-name').fill(name);
    const save = await sent(page, 'shared-items.create', () => page.getByTestId('save-template-save').click());
    const body = save.body as { kind?: string; from?: { subAccountId?: string; objectId?: string }; link?: string[] };
    if (save.status >= 300) broken.push(`saving answered ${save.status}: ${JSON.stringify(save.answer).slice(0, 300)}`);
    if (body.kind !== 'site' || body.from?.subAccountId !== sub(h, 'Acme') || body.from.objectId !== f.funnel.id) broken.push(`the save sent ${JSON.stringify(body)}`);
    if (JSON.stringify([...(body.link ?? [])].sort()) !== JSON.stringify([sub(h, 'Acme'), sub(h, 'Cedar')].sort())) broken.push(`the save linked ${JSON.stringify(body.link)}, not Acme and Cedar`);
  } finally {
    await close(page);
  }
  const saved = (await itemNames(h)).filter((n) => n === name).length;
  if (saved !== 1) broken.push(`the Account kept ${saved} items named "${name}"`);

  page = await opened(h, 'Cedar Admin', 'Cedar', 'sites');
  try {
    await tap(page, 'create-project');
    await tap(page, 'choice-manual');
    await tap(page, 'create-project-next');
    await tap(page, 'create-type-funnel');
    await page.getByTestId('create-project-name').fill(`Cedar from screen ${tagOf()}`);
    await tap(page, 'create-project-start');
    await page.getByRole('option', { name: 'A template' }).click({ timeout: WAIT });
    await tap(page, 'create-project-template-browse');
    await library(page, 'template');
    const line = page.getByTestId(`template-saved-${name}`).first();
    const text = (await shows(line)) ? (await line.innerText()).trim() : '';
    if (text !== `Saved by ${OWNER} from Acme`) broken.push(`Cedar's card says "${text}", not "Saved by ${OWNER} from Acme"`);
    await choose(page, 'template', name);
    const made = await sent(page, 'sites.projects.create', () => page.getByTestId('create-project-submit').click());
    const startSent = made.body['start'] as { kind?: string; id?: string } | undefined;
    if (made.status >= 300 || startSent?.kind !== 'shared-item') broken.push(`creating from the card sent ${JSON.stringify(made.body)} and got ${made.status}: ${JSON.stringify(made.answer).slice(0, 300)}`);
  } finally {
    await close(page);
  }

  page = await opened(h, OWNER, 'Acme', `sites/${f.forms.quiz.projectId}`);
  try {
    if (!(await menuHas(page, 'save-template', WAIT))) broken.push(`the Owner's quiz page has no Save as template; it says ${await words(page)}`);
  } finally {
    await close(page);
  }

  const without = async (label: string, who: string) => {
    for (const [what, at, inMenu] of [
      ['funnel', `sites/${f.funnel.id}`, true],
      ['quiz', `sites/${f.forms.quiz.projectId}`, false],
    ] as const) {
      const p = await opened(h, who, 'Acme', at);
      try {
        if (inMenu) await tap(p, 'publish-options');
        if (!(await menuHas(p, 'project-share', WAIT))) broken.push(`${label}'s ${what} page offers no share link; it says ${await words(p)}`);
        else if (await menuHas(p, 'save-template', 3_000)) broken.push(`${label} is offered Save as template on the ${what}`);
      } finally {
        await close(p);
      }
    }
  };
  await without("Acme's own Admin", 'Acme Admin');
  await asRole(h, 'Kim', Object.fromEntries(['sites', 'contacts', 'clients'].map((m) => [m, ALL])), () => without('a Role without Shared items', 'Kim'));
  must(broken, 'Save as template on screen');
}
