// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { aiUsage, ask, newSince, script } from '../_support/ai-gateway.ts';
import {
  S, USER, VIEW_ONLY, addressOf, asKim, assistant, call, connectDomain, done, files, forbiddenEach, getProject, heading, loggedByAssistant, mentions, open, ownHost,
  pageFile, pageOf, poll, preview, publish, refused, rest, savePage, section, siteWith, text, undoAction, web, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.seo.meta.ac1': BASE,
  'sites.seo.meta.ac2': BASE,
  'sites.seo.meta.ac3': BASE,
  'sites.seo.meta.ac4': BASE,
  'sites.seo.meta.ac5': BASE,
  'sites.seo.meta.ac6': [...BASE, 'grants.create', 'sites.files.read', 'sites.files.write'],
  'sites.seo.sitemap.ac1': [...BASE, 'sites.pages.update', 'sites.domains.add', 'sites.domains.verify'],
  'sites.seo.sitemap.ac2': BASE,
  'sites.seo.sitemap.ac3': BASE,
  'sites.seo.sitemap.ac4': [...BASE, 'sites.previews.create'],
  'sites.seo.sitemap.ac5': [...BASE, 'sites.blog.posts.create', 'sites.blog.posts.publish'],
  'sites.seo.sitemap.ac6': BASE,
  'sites.seo.schema.ac1': BASE,
  'sites.seo.schema.ac2': BASE,
  'sites.seo.schema.ac3': BASE,
  'sites.seo.schema.ac4': [...BASE, 'sites.pages.update', 'sites.previews.create', 'assistant.messages.send', 'wallet.usage.list'],
  'sites.seo.schema.ac5': [...BASE, 'sites.schema.set', 'sites.previews.create', 'activity-log.undo'],
};

const meta = (html: string, name: string): string | null => {
  const m = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html) ?? new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, 'i').exec(html);
  return m?.[1] ?? null;
};

function jsonLd(html: string): Record<string, unknown>[] {
  return [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].flatMap((m) => {
    const parsed = JSON.parse(m[1] ?? 'null') as unknown;
    return (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
  });
}

const LOCAL_BUSINESS = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'LocalBusiness',
  name: 'Acme Plumbing',
  address: { '@type': 'PostalAddress', streetAddress: '1 Rue de la Paix', addressLocality: 'Lyon', postalCode: '69001', addressCountry: 'FR' },
  openingHours: 'Mo-Fr 08:00-18:00',
});

const QUESTIONS = Array.from({ length: 8 }, (_, i) => ({ q: `Question ${i + 1}?`, a: `Answer ${i + 1}.` }));

async function sixPages(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]): Promise<Project> {
  return siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing', '/about', '/contact', '/thank-you']);
}

export default {
  'sites.seo.meta.ac1': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    const image = 'https://cdn.acme.example/services.png';
    await savePage(h, expect, site, pageOf(site, '/services').id, { seo: { title: 'Plumbing services in Lyon', description: 'Repairs, installs and emergencies.', image } });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const html = (await open(h, addressOf(live, '/services'))).body;
    expect.ok(/<title>Plumbing services in Lyon<\/title>/.test(html), 'the HTML carries the title');
    expect.equal(meta(html, 'description'), 'Repairs, installs and emergencies.', 'the description');
    expect.equal(meta(html, 'og:image'), image, 'and the social image a link preview shows');
  },
  'sites.seo.meta.ac2': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.PageUpdate, { projectId: site.id, pageId: pageOf(site, '/services').id, seo: { title: 'Changed' } }), 'changing the title'));
  },
  'sites.seo.meta.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    const message = refused(expect, await call(rest(h, USER), S.PageUpdate, { projectId: site.id, pageId: pageOf(site, '/services').id, seo: { canonical: 'not a link' } }), 'invalid_input', "a canonical address of 'not a link'", 'seo.canonical');
    mentions(expect, message, ['https'], 'it must be a full https address');
  },
  'sites.seo.meta.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/thank-you']);
    await savePage(h, expect, site, pageOf(site, '/thank-you').id, { seo: { noindex: true } });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const html = (await open(h, addressOf(live, '/thank-you'))).body;
    expect.ok(/noindex/i.test(meta(html, 'robots') ?? ''), 'the page carries a noindex rule');
    expect.ok(!(await open(h, addressOf(live, '/sitemap.xml'))).body.includes('thank-you'), 'and is left out of the sitemap');
  },
  'sites.seo.meta.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing']);
    await savePage(h, expect, site, pageOf(site, '/services').id, { seo: { title: 'Acme' } });
    const out = await savePage(h, expect, site, pageOf(site, '/pricing').id, { seo: { title: 'Acme' } });
    const shared = out.warnings.filter((w) => w.kind === 'shared-title').map((w) => w.pageId).sort();
    expect.equal(shared, [pageOf(site, '/services').id, pageOf(site, '/pricing').id].sort(), 'the editor warns on both');
    await publish(h, expect, out.project);
  },
  'sites.seo.meta.ac6': async ({ h, expect }) => {
    const site = await sixPages(h, expect);
    const { grant, driver } = await assistant(h, expect);
    const read = await files(h, expect, site, driver);
    const written = site.pages.map((p) => {
      const file = pageFile(read, p.id);
      return { path: file.path, content: JSON.stringify({ ...file.json, seo: { title: `Acme ${p.path}`, description: `About ${p.path} at Acme.`, image: null, canonical: null, noindex: false } }) };
    });
    const out = await done(expect, driver, S.FilesWrite, { projectId: site.id, files: written }, 'the assistant writing six titles and descriptions');
    expect.equal(out.version, site.version + 1, 'saved as one version');
    const now = await getProject(h, expect, site.id);
    expect.ok(now.pages.every((p) => p.seo.title === `Acme ${p.path}` && (p.seo.description ?? '').length > 0), 'each page has them');
    await loggedByAssistant(h, expect, site.id, grant.id, USER, 'the write');
  },

  'sites.seo.sitemap.ac1': async ({ h, expect }) => {
    const site = await sixPages(h, expect);
    await savePage(h, expect, site, pageOf(site, '/thank-you').id, { seo: { noindex: true } });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const host = ownHost(h, 'www.acmehome.example');
    await connectDomain(h, expect, live, host);
    const xml = (await open(h, `https://${host}/sitemap.xml`)).body;
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1] ?? '');
    expect.equal(locs.length, 5, `it lists the 5 indexable pages (${locs.join(', ')})`);
    expect.ok(!locs.some((l) => l.includes('thank-you')), 'without the hidden one');
    expect.equal([...xml.matchAll(/<lastmod>/g)].length, 5, 'with their last change dates');
  },
  'sites.seo.sitemap.ac2': async ({ h, expect }) => {
    const site = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/']));
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.SeoFilesUpdate, { projectId: site.id, robots: 'User-agent: *\nAllow: /\n' }), 'editing the robots file'));
  },
  'sites.seo.sitemap.ac3': async ({ h, expect }) => {
    const site = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/']));
    const before = await done(expect, rest(h, USER), S.SeoFilesGet, { projectId: site.id }, 'reading the robots file');
    const message = refused(expect, await call(rest(h, USER), S.SeoFilesUpdate, { projectId: site.id, robots: 'User-agent: *\nPlease do not crawl\n' }), 'invalid_input', 'a robots file with a bad line', 'robots');
    mentions(expect, message, ['Please do not crawl'], 'the refusal names the line');
    expect.equal((await done(expect, rest(h, USER), S.SeoFilesGet, { projectId: site.id }, 'reading it again')).robots, before.robots, 'the old file stays');
  },
  'sites.seo.sitemap.ac4': async ({ h, expect }) => {
    const sale = await siteWith(h, expect, 'Spring sale', ['/', '/offer']);
    const link = new URL((await preview(h, expect, sale)).url);
    const robots = await open(h, `${link.origin}/robots.txt`);
    expect.ok(/User-agent:\s*\*/i.test(robots.body) && /Disallow:\s*\/\s*$/im.test(robots.body), 'the preview domain blocks every crawler');
    const page = await open(h, link.href);
    expect.ok(/noindex/i.test(page.response.headers.get('x-robots-tag') ?? '') || /noindex/i.test(meta(page.body, 'robots') ?? ''), 'and every page carries noindex');
  },
  'sites.seo.sitemap.ac5': async ({ h, expect }) => {
    const blog = await publish(h, expect, await done(expect, rest(h, USER), S.ProjectCreate, { type: 'blog', name: `Acme news ${Date.now()}` }, 'a blog'));
    const post = await done(expect, rest(h, USER), S.PostCreate, { projectId: blog.id, title: 'Spring care', document: web([section(text('Brush your boots.'))]) }, 'writing a post');
    const published = await done(expect, rest(h, USER), S.PostPublish, { id: post.id }, 'publishing it');
    await poll(async () => ((await open(h, addressOf(blog, '/sitemap.xml'))).body.includes(published.slug) ? true : null), 'the sitemap to list the post', 60_000);
  },
  'sites.seo.sitemap.ac6': async ({ h, expect }) => {
    const site = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/']));
    await done(expect, rest(h, USER), S.SeoFilesUpdate, { projectId: site.id, llms: '# Acme\n> Plumbers in Lyon since 1990.\n' }, 'editing llms.txt');
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    expect.ok((await open(h, addressOf(live, '/llms.txt'))).body.includes('Plumbers in Lyon since 1990.'), '/llms.txt serves the new text');
  },

  'sites.seo.schema.ac1': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    await done(expect, rest(h, USER), S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/contact').id, markup: LOCAL_BUSINESS }, 'adding local business markup');
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const found = jsonLd((await open(h, addressOf(live, '/contact'))).body).find((x) => x['@type'] === 'LocalBusiness');
    expect.ok(found !== undefined, 'the page carries the markup, read without errors');
    expect.equal([found?.['name'], (found?.['address'] as Record<string, unknown> | undefined)?.['addressLocality'], found?.['openingHours']], ['Acme Plumbing', 'Lyon', 'Mo-Fr 08:00-18:00'], "with the business's name, address and opening hours");
  },
  'sites.seo.schema.ac2': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/contact').id, markup: LOCAL_BUSINESS }), 'adding markup'));
  },
  'sites.seo.schema.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    const message = refused(expect, await call(rest(h, USER), S.SchemaSet, { projectId: site.id, pageId: pageOf(site, '/contact').id, markup: '{"@type": "LocalBusiness", "name": }' }), 'invalid_input', 'markup that is not JSON', 'markup');
    mentions(expect, message, ['position'], 'with the position of the error');
  },
  'sites.seo.schema.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/faq']);
    const faq = pageOf(site, '/faq');
    await savePage(h, expect, site, faq.id, { document: web(QUESTIONS.map((x) => section(heading(x.q), text(x.a)))) });
    const before = await aiUsage(h, expect);
    const markup = { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: QUESTIONS.map((x) => ({ '@type': 'Question', name: x.q, acceptedAnswer: { '@type': 'Answer', text: x.a } })) };
    script(h, [{ tool: 'sites.schema.generate', input: { projectId: site.id, pageId: faq.id, type: 'FAQPage' } }, { text: JSON.stringify(markup) }, { text: 'Added FAQ markup to /faq.' }]);
    await ask(h, expect, 'Draft FAQ markup for /faq');
    const shown = jsonLd((await open(h, (await preview(h, expect, site, { pageId: faq.id })).url)).body).find((x) => x['@type'] === 'FAQPage');
    expect.equal((shown?.['mainEntity'] as unknown[] | undefined)?.length, 8, 'FAQ markup built from the 8 questions is on the draft');
    expect.ok(newSince(await aiUsage(h, expect), before).length > 0, "the AI use is charged to Acme's Wallet");
  },
  'sites.seo.schema.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    const contact = pageOf(site, '/contact');
    await done(expect, rest(h, USER), S.SchemaSet, { projectId: site.id, pageId: contact.id, markup: LOCAL_BUSINESS }, 'adding the markup');
    await done(expect, rest(h, USER), S.SchemaDelete, { projectId: site.id, pageId: contact.id }, 'removing it');
    await undoAction(h, expect, site.id, S.SchemaDelete.name);
    const shown = jsonLd((await open(h, (await preview(h, expect, site, { pageId: contact.id })).url)).body);
    expect.ok(shown.some((x) => x['@type'] === 'LocalBusiness'), 'the markup is back on the draft page');
  },
} satisfies Bindings;
