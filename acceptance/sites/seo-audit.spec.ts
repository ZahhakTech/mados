// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { product } from '../_support/payments.ts';
import {
  MISSING, S, USER, acmeNews, addressOf, asKim, button, c, call, done, forbiddenEach, getProject, heading, open, pageOf, post, publish, refused, rest, savePage, section,
  siteWith, text, web, without, type Project,
} from './helpers.ts';
import { PageSeoUpdate, SeoAudit } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update'];

export const uses: BindingFile['uses'] = {
  'sites.seo.audit.ac1': BASE,
  'sites.seo.audit.ac2': BASE,
  'sites.seo.audit.ac3': [...BASE, 'sites.files.write', 'sites.blog.posts.create', 'sites.blog.posts.publish', 'payments.products.create'],
  'sites.seo.audit.ac4': BASE,
  'sites.seo.audit.ac5': BASE,
  'sites.seo.audit.ac6': BASE,
  'sites.seo.audit.ac7': BASE,
};

type H = Parameters<typeof rest>[0];
type E = Parameters<typeof done>[0];

const FOUR = ['no-title', 'missing-alt', 'several-main-headings', 'broken-link'] as const;
const PICTURE = 'https://images.acmeplumbing.example/van.jpg';

const warningsOf = async (h: H, expect: E, site: Project, pageId?: string) =>
  (await done(expect, rest(h, USER), SeoAudit, { projectId: site.id, ...(pageId === undefined ? {} : { pageId }) }, 'reading the SEO warnings')).warnings;

async function fourWarnings(h: H, expect: E): Promise<{ site: Project; pageId: string }> {
  const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing']);
  const page = pageOf(site, '/services');
  await savePage(h, expect, site, page.id, {
    document: web([section(heading('Plumbing services'), c('image', { src: PICTURE }), heading('Boilers and radiators'), button('See our prices', '/pricng'))]),
  });
  return { site: await getProject(h, expect, site.id), pageId: page.id };
}

export default {
  'sites.seo.audit.ac1': async ({ h, expect }) => {
    const { site, pageId } = await fourWarnings(h, expect);
    const name = pageOf(site, pageId).name;
    const warnings = await warningsOf(h, expect, site, pageId);
    for (const kind of FOUR) {
      const shown = warnings.filter((w) => w.kind === kind);
      expect.equal(shown.length, 1, `the ${kind} warning shows once (${JSON.stringify(warnings.map((w) => w.kind))})`);
      expect.ok(shown.every((w) => w.pageId === pageId && w.message.includes(name)), `it names the page: ${shown.map((w) => w.message).join(' ')}`);
    }
    expect.ok(warnings.some((w) => w.kind === 'broken-link' && w.message.includes('/pricng')), 'the broken link is named');
  },
  'sites.seo.audit.ac2': async ({ h, expect }) => {
    const { site, pageId } = await fourWarnings(h, expect);
    const given = new Set((await warningsOf(h, expect, site, pageId)).map((w) => w.kind));
    expect.ok(FOUR.every((kind) => given.has(kind)), `the four warnings show first (${[...given].join(', ')})`);
    await savePage(h, expect, site, pageId, {
      seo: { title: 'Plumbing services in Lyon' },
      document: web([section(heading('Plumbing services'), c('image', { src: PICTURE, alt: 'Our van outside a house in Lyon' }), heading('Boilers and radiators', { level: 2 }), button('See our prices', '/pricing'))]),
    });
    const left = (await warningsOf(h, expect, site, pageId)).filter((w) => (FOUR as readonly string[]).includes(w.kind));
    expect.equal(left, [], 'none of the four shows');
  },
  'sites.seo.audit.ac3': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const written = await post(h, expect, blog, 'Winter boiler care');
    const slug = (await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, 'publishing the post')).slug;
    const kit = await product(h, expect, { name: 'Radiator valve', monthly: null });
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing']);
    await done(expect, rest(h, USER), S.FilesWrite, { projectId: site.id, files: [{ path: 'assets/price-list.pdf', content: Buffer.from('%PDF-1.4\n% Acme price list\n%%EOF\n').toString('base64') }] }, 'uploading the price list');
    const page = pageOf(site, '/services');
    await savePage(h, expect, site, page.id, {
      document: web([
        section(heading('Plumbing services'), text('Everything we fix.'), button('Our prices', '/pricing'), button('Sign up', '#signup'), button('Boiler care', `/blog/${slug}`), button('Buy a valve', `/products/${kit.id}`), button('Price list', '/assets/price-list.pdf')),
        c('section', { id: 'signup' }, [heading('Sign up', { level: 2 })]),
      ]),
    });
    const broken = (await warningsOf(h, expect, site, page.id)).filter((w) => w.kind === 'broken-link');
    expect.equal(broken.map((w) => w.message), [], 'none of those links is called broken');
  },
  'sites.seo.audit.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing']);
    const warnings = await warningsOf(h, expect, site);
    for (const page of site.pages) expect.ok(warnings.some((w) => w.pageId === page.id), `${page.path} has warnings`);
    const live = await publish(h, expect, site);
    expect.equal(live.status, 'published', 'it goes live');
    for (const page of site.pages) expect.equal((await open(h, addressOf(live, page.path))).status, 200, `${page.path} is served`);
  },
  'sites.seo.audit.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/thank-you']);
    const services = pageOf(site, '/services').id;
    const hidden = pageOf(site, '/thank-you').id;
    await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: services, seo: { title: 'Acme Plumbing' } }, 'titling /services');
    await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: hidden, seo: { title: 'Acme Plumbing', noindex: true } }, 'titling /thank-you the same and hiding it');
    const warnings = await warningsOf(h, expect, site);
    const shared = warnings.filter((w) => w.kind === 'shared-title').map((w) => w.pageId).sort();
    expect.equal(shared, [services, hidden].sort(), 'the shared title shows on both');
    expect.ok(warnings.some((w) => w.pageId === services && w.kind === 'no-description'), '/services, in search, is asked for a description');
    expect.ok(!warnings.some((w) => w.pageId === hidden && w.kind === 'no-description'), 'the hidden page is not');
  },
  'sites.seo.audit.ac7': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, SeoAudit, { projectId: site.id }), "reading the Site's warnings"));
  },
  'sites.seo.audit.ac6': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    refused(expect, await call(rest(h, USER), SeoAudit, { projectId: site.id, pageId: MISSING }), 'not_found', 'the warnings of a page id that does not exist');
  },
} satisfies Bindings;
