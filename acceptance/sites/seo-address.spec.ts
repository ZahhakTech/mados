// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, USER, addressOf, asKim, call, connectDomain, done, forbiddenEach, open, ownHost, pageOf, publish, refused, rest, siteWith, without } from './helpers.ts';
import { PageSeoUpdate, ProjectSeoGet, canonicals, metas, robotsWords } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create'];

export const uses: BindingFile['uses'] = {
  'sites.seo.address.ac1': BASE,
  'sites.seo.address.ac2': [...BASE, 'sites.domains.add', 'sites.domains.verify'],
  'sites.seo.address.ac3': BASE,
  'sites.seo.address.ac4': BASE,
  'sites.seo.address.ac5': BASE,
  'sites.seo.address.ac6': BASE,
  'sites.seo.address.ac7': BASE,
};

const OTHER = 'https://www.acme-plumbing.example/prices-and-plans';

export default {
  'sites.seo.address.ac1': async ({ h, expect }) => {
    const live = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/pricing']));
    const shown = await open(h, addressOf(live, '/pricing'));
    expect.equal(shown.status, 200, '/pricing is served');
    const own = `https://${new URL(live.live.url).host}/pricing`;
    expect.equal(canonicals(shown.body), [own], 'one canonical link, /pricing on the Site\'s own host');
    expect.equal(metas(shown.body, 'og:url'), [own], 'and one sharing address, the same');
  },
  'sites.seo.address.ac2': async ({ h, expect }) => {
    const live = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/pricing', '/about'], ADMIN), ADMIN);
    const domain = ownHost(h, 'www.acmeplumbing.example');
    await connectDomain(h, expect, live, domain);
    const page = await open(h, addressOf(live, '/pricing'));
    expect.equal(canonicals(page.body), [`https://${domain}/pricing`], 'the canonical link on the Site\'s own host names the custom domain');
    const locs = [...(await open(h, addressOf(live, '/sitemap.xml'))).body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1] ?? '');
    expect.ok(locs.length >= 3 && locs.every((loc) => loc.startsWith(`https://${domain}/`)), `every sitemap address is on ${domain} (${locs.join(', ')})`);
    const sitemapLines = (await open(h, addressOf(live, '/robots.txt'))).body.split(/\r?\n/).filter((l) => /^sitemap\s*:/i.test(l.trim()));
    expect.equal(sitemapLines.map((l) => l.replace(/^sitemap\s*:\s*/i, '').trim()), [`https://${domain}/sitemap.xml`], "the robots file's sitemap line is on the custom domain");
  },
  'sites.seo.address.ac3': async ({ h, expect }) => {
    const live = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/pricing']));
    const slashed = await open(h, `${addressOf(live, '/pricing')}/`);
    expect.equal(slashed.status, 200, `/pricing/ is served, not redirected (${slashed.status} ${slashed.response.headers.get('location') ?? ''})`);
    expect.ok(slashed.body.includes('Page /pricing'), 'it is the /pricing page');
    expect.equal(canonicals(slashed.body), [`https://${new URL(live.live.url).host}/pricing`], 'its canonical link names /pricing without the slash');
  },
  'sites.seo.address.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/thank-you']);
    const page = pageOf(site, '/thank-you');
    await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: page.id, seo: { nofollow: true } }, 'setting its links not to be followed');
    let live = await publish(h, expect, site);
    expect.equal(robotsWords((await open(h, addressOf(live, '/thank-you'))).body), ['nofollow'], 'the page tells search engines nofollow alone');
    await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: page.id, seo: { noindex: true } }, 'also hiding it from search');
    live = await publish(h, expect, site);
    expect.equal(robotsWords((await open(h, addressOf(live, '/thank-you'))).body), ['nofollow', 'noindex'], 'then noindex and nofollow');
    const read = (await done(expect, rest(h, USER), ProjectSeoGet, { id: site.id }, 'reading the page')).pages.find((p) => p.id === page.id);
    expect.equal([read?.seo.noindex, read?.seo.nofollow], [true, true], 'reading the page answers both choices');
  },
  'sites.seo.address.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/pricing']);
    await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/pricing').id, seo: { canonical: OTHER } }, 'setting its own canonical');
    const live = await publish(h, expect, site);
    const html = (await open(h, addressOf(live, '/pricing'))).body;
    expect.equal(canonicals(html), [OTHER], 'it keeps that canonical and no second one');
  },
  'sites.seo.address.ac6': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/pricing']);
    const before = await done(expect, rest(h, USER), ProjectSeoGet, { id: site.id }, 'reading the project');
    refused(expect, await call(rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/pricing').id, seo: { canonical: 'our pricing page' } }), 'invalid_input', "a canonical of 'our pricing page'", 'seo.canonical');
    const after = await done(expect, rest(h, USER), ProjectSeoGet, { id: site.id }, 'reading it again');
    expect.equal(after.version, before.version, 'no new version');
    expect.equal(after.pages.find((p) => p.path === '/pricing')?.seo, before.pages.find((p) => p.path === '/pricing')?.seo, 'the page is unchanged');
  },
  'sites.seo.address.ac7': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/pricing']);
    await asKim(h, without('edit'), async (kim) => forbiddenEach(expect, await call(kim, PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/pricing').id, seo: { noindex: true } }), 'hiding it from search'));
    const read = (await done(expect, rest(h, USER), ProjectSeoGet, { id: site.id }, 'reading the page')).pages.find((p) => p.path === '/pricing');
    expect.equal(read?.seo.noindex, false, 'it is not hidden');
  },
} satisfies Bindings;
