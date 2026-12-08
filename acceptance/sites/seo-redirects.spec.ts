// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { S, USER, addressOf, asKim, call, done, forbiddenEach, getProject, mentions, open, pageOf, publish, refused, rest, siteWith, undoAction, without, type Project } from './helpers.ts';
import { PageSeoUpdate, RedirectsList } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.redirects.list'];

export const uses: BindingFile['uses'] = {
  'sites.seo.redirect-on-move.ac1': [...BASE, 'sites.projects.publish'],
  'sites.seo.redirect-on-move.ac2': [...BASE, 'sites.projects.publish'],
  'sites.seo.redirect-on-move.ac3': [...BASE, 'sites.projects.publish'],
  'sites.seo.redirect-on-move.ac4': BASE,
  'sites.seo.redirect-on-move.ac5': [...BASE, 'sites.projects.publish', 'activity-log.undo'],
  'sites.seo.redirect-on-move.ac6': [...BASE, 'sites.projects.publish'],
  'sites.seo.redirect-on-move.ac7': [...BASE, 'sites.projects.publish'],
};

type H = Parameters<typeof rest>[0];
type E = Parameters<typeof done>[0];

async function livePrices(h: H, expect: E, more: string[] = []): Promise<Project> {
  const site = await siteWith(h, expect, 'Acme home', ['/', '/prices', ...more]);
  await publish(h, expect, site);
  return getProject(h, expect, site.id);
}

async function move(h: H, expect: E, site: Project, pageId: string, path: string): Promise<void> {
  await done(expect, rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId, path }, `moving the page to ${path}`);
}

const redirectsOf = async (h: H, expect: E, site: Project) => (await done(expect, rest(h, USER), RedirectsList, { projectId: site.id }, 'reading the redirects')).redirects;

async function sendsTo(h: H, expect: E, live: Project, path: string): Promise<string | null> {
  if (!live.live) throw new Error(`'${live.name}' is not live`);
  const shown = await open(h, addressOf({ live: live.live }, path));
  if (shown.status === 200) return null;
  expect.ok(shown.status === 301 || shown.status === 308, `${path} answers a permanent redirect (${shown.status})`);
  return new URL(shown.response.headers.get('location') ?? '', addressOf({ live: live.live })).pathname;
}

export default {
  'sites.seo.redirect-on-move.ac1': async ({ h, expect }) => {
    const site = await livePrices(h, expect);
    await move(h, expect, site, pageOf(site, '/prices').id, '/pricing');
    const live = await publish(h, expect, site);
    expect.equal(await sendsTo(h, expect, live, '/prices'), '/pricing', '/prices redirects permanently to /pricing');
    expect.equal(await sendsTo(h, expect, live, '/pricing'), null, '/pricing is served');
  },
  'sites.seo.redirect-on-move.ac2': async ({ h, expect }) => {
    const site = await livePrices(h, expect);
    await done(expect, rest(h, USER), S.RedirectsSet, { projectId: site.id, from: '/offers', to: '/prices', permanent: true }, 'a redirect from /offers to /prices');
    await move(h, expect, site, pageOf(site, '/prices').id, '/pricing');
    expect.ok((await redirectsOf(h, expect, site)).some((r) => r.from === '/offers' && r.to === '/pricing'), 'the redirect from /offers now names /pricing');
    const live = await publish(h, expect, site);
    expect.equal(await sendsTo(h, expect, live, '/offers'), '/pricing', '/offers goes straight to /pricing');
  },
  'sites.seo.redirect-on-move.ac3': async ({ h, expect }) => {
    const site = await livePrices(h, expect);
    const id = pageOf(site, '/prices').id;
    await move(h, expect, site, id, '/pricing');
    await publish(h, expect, site);
    await move(h, expect, site, id, '/prices');
    const live = await publish(h, expect, site);
    expect.equal(await sendsTo(h, expect, live, '/prices'), null, '/prices is served');
    expect.equal(await sendsTo(h, expect, live, '/pricing'), '/prices', '/pricing redirects to it');
    for (const r of await redirectsOf(h, expect, site)) {
      const seen = new Set<string>([r.from]);
      let at: string | null = r.from;
      while (at !== null) {
        at = await sendsTo(h, expect, live, at);
        expect.ok(at === null || !seen.has(at), `${r.from} redirects in a loop (${[...seen].join(' -> ')} -> ${at ?? ''})`);
        if (at !== null) seen.add(at);
      }
    }
  },
  'sites.seo.redirect-on-move.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/prices']);
    expect.equal(site.live, null, 'the Site was never published');
    await move(h, expect, site, pageOf(site, '/prices').id, '/pricing');
    expect.equal(await redirectsOf(h, expect, site), [], 'no redirect is added');
  },
  'sites.seo.redirect-on-move.ac5': async ({ h, expect }) => {
    const site = await livePrices(h, expect);
    const id = pageOf(site, '/prices').id;
    await move(h, expect, site, id, '/pricing');
    expect.ok((await redirectsOf(h, expect, site)).some((r) => r.from === '/prices'), 'the move added its redirect');
    await undoAction(h, expect, site.id, S.PageUpdate.name);
    expect.equal(pageOf(await getProject(h, expect, site.id), id).path, '/prices', 'the page is at /prices again');
    expect.equal(await redirectsOf(h, expect, site), [], 'and the redirect is gone');
  },
  'sites.seo.redirect-on-move.ac6': async ({ h, expect }) => {
    const site = await livePrices(h, expect, ['/pricing']);
    const message = refused(expect, await call(rest(h, USER), PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/prices').id, path: '/pricing' }), 'invalid_input', 'moving /prices onto /pricing', 'path');
    mentions(expect, message, ['/pricing', 'already'], 'it says another page has that address');
    const now = await getProject(h, expect, site.id);
    expect.equal([now.version, now.pages.map((p) => p.path).sort()], [site.version, ['/', '/prices', '/pricing']], 'nothing changes');
    expect.equal(await redirectsOf(h, expect, site), [], 'and no redirect is added');
  },
  'sites.seo.redirect-on-move.ac7': async ({ h, expect }) => {
    const site = await livePrices(h, expect);
    await asKim(h, without('edit'), async (kim) => forbiddenEach(expect, await call(kim, PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/prices').id, path: '/pricing' }), 'moving it'));
    expect.equal(pageOf(await getProject(h, expect, site.id), '/prices').path, '/prices', 'the page stays');
    expect.equal(await redirectsOf(h, expect, site), [], 'no redirect is added');
  },
} satisfies Bindings;
