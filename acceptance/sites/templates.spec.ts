// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, DAY, KIM, S, USER, asKim, brandPrimary, call, done, firstPage, forbiddenEach, form, getProject, heading, listed, loggedBy, mentions, open, placeForm,
  preview, publish, refused, rest, savePage, section, snapshotToCedar, springSale, submissions, submit, texts, visitor, web, without, ownHost, connectDomain, addressOf,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get'];
const SHARED = [...BASE, 'sites.pages.update', 'sites.projects.publish', 'sites.forms.create', 'sites.forms.submit', 'sites.submissions.list', 'sites.domains.add', 'sites.domains.verify'];

export const uses: BindingFile['uses'] = {
  'sites.template.use.ac1': [...BASE, 'sites.previews.create', 'brands.theme.get'],
  'sites.template.use.ac2': SHARED,
  'sites.template.use.ac3': ['sites.templates.list'],
  'sites.template.use.ac4': BASE,
  'sites.template.use.ac5': [...BASE, 'sites.pages.update'],
  'sites.template.use.ac6': [...SHARED, 'snapshots.create', 'snapshots.apply', 'snapshots.history.get'],
};

const tokenOf = (url: string | null): string => {
  if (!url) throw new Error('the share link has no address');
  return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
};

async function libraryFunnel(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const list = await done(expect, rest(h, USER), S.TemplatesList, { type: 'funnel' }, 'opening the template library');
  const one = list.templates.find((t) => t.source === 'library');
  if (!one) throw new Error('the template library has no funnel template');
  return one;
}

export default {
  'sites.template.use.ac6': async ({ h, expect }) => {
    let sale = await springSale(h, expect, { who: 'Acme Admin' });
    const quote = await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }]);
    sale = await placeForm(h, expect, sale, quote.id);
    const live = await publish(h, expect, sale);
    await connectDomain(h, expect, live, ownHost(h, 'www.acmehome.example'));
    await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, publish: true }, 'publishing the form');
    expect.done(await submit(visitor(h), quote.id, { email: 'ada@example.com' }, { pageUrl: addressOf(live) }), 'a submission');
    const ids = await snapshotToCedar(h, expect, [{ kind: 'site', id: sale.id }]);
    const cedarId = ids.get(sale.id);
    if (!cedarId) throw new Error("Cedar got no copy of 'Spring sale'");
    const copy = await getProject(h, expect, cedarId, 'Cedar Admin', 'Cedar');
    expect.equal([copy.status, copy.live, copy.domain], ['draft', null, null], "Cedar gets 'Spring sale' as an unpublished draft without Acme's domain");
    for (const id of copy.pages.flatMap((p) => p.document.body.filter((x) => x.type === 'form').map((x) => String(x.props?.['formId'])))) {
      expect.equal((await submissions(h, expect, id, 'Cedar Admin')).submissions.length, 0, 'and without its submissions');
    }
  },
  'sites.template.use.ac1': async ({ h, expect }) => {
    const template = await libraryFunnel(h, expect);
    const copy = await done(expect, rest(h, USER), S.ProjectCopy, { templateId: template.id, name: 'Spring sale' }, 'starting from a template');
    expect.equal([copy.type, copy.status], ['funnel', 'draft'], 'a draft funnel in Acme');
    expect.ok(!('colour.primary' in copy.styles.tokens) || copy.styles.tokens['colour.primary']?.toLowerCase() === (await brandPrimary(h, expect)), 'the copy keeps the Brand\'s primary colour');
    const shown = await open(h, (await preview(h, expect, copy)).url);
    expect.ok(shown.body.toLowerCase().includes(await brandPrimary(h, expect)), "the copy renders in the Brand's colours");
    await loggedBy(h, expect, copy.id, USER, 'the copy');
  },
  'sites.template.use.ac2': async ({ h, expect }) => {
    let sale = await springSale(h, expect);
    const quote = await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }]);
    sale = await placeForm(h, expect, sale, quote.id);
    const live = await publish(h, expect, sale);
    await connectDomain(h, expect, live, ownHost(h, 'www.acmehome.example'));
    await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, publish: true }, 'publishing the form');
    for (let i = 0; i < 40; i++) expect.done(await submit(visitor(h), quote.id, { email: `buyer${i}@example.com` }, { pageUrl: addressOf(live) }), `submission ${i + 1}`);
    const link = await done(expect, rest(h, USER), S.ProjectShare, { id: sale.id, on: true }, 'making a share link');
    const copy = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.ProjectCopy, { shareToken: tokenOf(link.url) }, 'copying it into Birch');
    expect.equal([copy.status, copy.domain, copy.live], ['draft', null, null], 'a draft in Birch with no domain');
    expect.equal(copy.pages.map((p) => texts(p.document.body)), (await getProject(h, expect, sale.id)).pages.map((p) => texts(p.document.body)), 'the pages and components come across');
    const formIds = copy.pages.flatMap((p) => p.document.body.filter((x) => x.type === 'form').map((x) => String(x.props?.['formId'])));
    for (const id of formIds) {
      expect.ok(id !== quote.id, "the copy's form is Birch's own");
      expect.equal((await submissions(h, expect, id, BIRCH_ADMIN)).submissions.length, 0, 'no submission comes across');
    }
    const figures = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.AnalyticsQuery, { projectId: copy.id, from: new Date(h.clock.now() - 30 * DAY).toISOString(), to: new Date(h.clock.now()).toISOString() }, "reading the copy's analytics");
    expect.equal(figures.totals['visits'] ?? 0, 0, 'no analytics come across');
  },
  'sites.template.use.ac3': async ({ h, expect }) => {
    const template = await libraryFunnel(h, expect);
    const name = `From template ${Date.now()}`;
    await asKim(h, without('create'), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbiddenEach(expect, await call(d, S.ProjectCopy, { templateId: template.id, name }), `starting from a template over ${d.surface}`);
    });
    expect.equal((await listed(h, expect, { query: name })).length, 0, 'nothing is copied');
  },
  'sites.template.use.ac4': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const link = await done(expect, rest(h, USER), S.ProjectShare, { id: sale.id, on: true }, 'making a share link');
    await done(expect, rest(h, USER), S.ProjectShare, { id: sale.id, on: false }, 'switching it off');
    const before = (await listed(h, expect, {}, BIRCH_ADMIN, 'Birch')).length;
    const message = refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), S.ProjectCopy, { shareToken: tokenOf(link.url) }), 'invalid_input', 'opening the switched-off link', 'shareToken');
    mentions(expect, message, ['no longer'], 'the link says it no longer works');
    expect.equal((await listed(h, expect, {}, BIRCH_ADMIN, 'Birch')).length, before, 'nothing is copied');
  },
  'sites.template.use.ac5': async ({ h, expect }) => {
    const source = await springSale(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    await savePage(h, expect, source, firstPage(source).id, { document: web([section(heading('Original offer'))]) }, BIRCH_ADMIN, rest(h, BIRCH_ADMIN, 'Birch'));
    const link = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.ProjectShare, { id: source.id, on: true }, 'Birch sharing its funnel');
    const copy = await done(expect, rest(h, USER), S.ProjectCopy, { shareToken: tokenOf(link.url) }, 'Acme copying it');
    await h.clock.advance(7 * DAY);
    await savePage(h, expect, source, firstPage(source).id, { document: web([section(heading('Changed by the author'))]) }, BIRCH_ADMIN, rest(h, BIRCH_ADMIN, 'Birch'));
    const now = await getProject(h, expect, copy.id);
    const words = now.pages.flatMap((p) => texts(p.document.body));
    expect.ok(words.includes('Original offer') && !words.includes('Changed by the author'), "Acme's copy is unchanged");
  },
} satisfies Bindings;

