// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  S, USER, VIEW_ONLY, addPage, addressOf, asKim, call, done, forbiddenEach, funnelWith, getProject, heading, mentions, open, pageOf, publish, refused, rest,
  savePage, section, siteWith, undo, web, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update'];
const PUBLISHING = [...BASE, 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.page.manage.ac1': BASE,
  'sites.page.manage.ac2': BASE,
  'sites.page.manage.ac3': BASE,
  'sites.page.manage.ac4': PUBLISHING,
  'sites.page.manage.ac5': BASE,
  'sites.page.manage.ac6': PUBLISHING,
  'sites.page.manage.ac7': PUBLISHING,
  'sites.page.manage.ac8': [...BASE, 'activity-log.undo'],
};

function order(p: Project): string[] {
  const byId = new Map(p.pages.map((x) => [x.id, x]));
  const pointedAt = new Set(p.pages.map((x) => x.next).filter((x): x is string => x !== null));
  let at = p.pages.find((x) => !pointedAt.has(x.id));
  const out: string[] = [];
  while (at && out.length <= p.pages.length) {
    out.push(at.name);
    at = at.next === null ? undefined : byId.get(at.next);
  }
  return out;
}

export default {
  'sites.page.manage.ac1': async ({ h, expect }) => {
    const sale = await funnelWith(h, expect, 'Spring sale', ['opt-in', 'thank you']);
    await addPage(h, expect, sale, 'offer', '/offer', [section(heading('Offer'))], pageOf(sale, 'opt-in').id);
    const now = await getProject(h, expect, sale.id);
    expect.equal(order(now), ['opt-in', 'offer', 'thank you'], "the opt-in step leads to 'offer', and 'offer' to 'thank you'");
    expect.equal(pageOf(now, 'opt-in').next, pageOf(now, 'offer').id, "the opt-in step's next button leads to 'offer'");
  },
  'sites.page.manage.ac2': async ({ h, expect }) => {
    const sale = await funnelWith(h, expect, 'Spring sale', ['opt-in', 'thank you']);
    await asKim(h, VIEW_ONLY, async (kim) => {
      forbiddenEach(expect, await call(kim, S.PageCreate, { projectId: sale.id, name: 'extra', path: '/extra' }), 'adding a page');
    });
    expect.equal((await getProject(h, expect, sale.id)).pages.length, 2, 'nothing changes');
  },
  'sites.page.manage.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/about']);
    const about = pageOf(site, '/about');
    const message = refused(expect, await call(rest(h, USER), S.PageUpdate, { projectId: site.id, pageId: about.id, path: '/services' }), 'invalid_input', 'giving another page /services', 'path');
    mentions(expect, message, ['already'], 'the path is already used on that domain');
    expect.equal(pageOf(await getProject(h, expect, site.id), about.id).path, '/about', 'nothing changes');
  },
  'sites.page.manage.ac4': async ({ h, expect }) => {
    let site = await siteWith(h, expect, 'Acme home', ['/', '/old-pricing']);
    await publish(h, expect, site);
    await savePage(h, expect, site, pageOf(site, '/old-pricing').id, { path: '/pricing' });
    await done(expect, rest(h, USER), S.RedirectsSet, { projectId: site.id, from: '/old-pricing', to: '/pricing', permanent: true }, 'adding the redirect');
    const live = await publish(h, expect, (site = await getProject(h, expect, site.id)));
    const shown = await open(h, addressOf(live, '/old-pricing'));
    expect.ok(shown.status === 301 || shown.status === 308, `/old-pricing answers with a permanent redirect (${shown.status})`);
    expect.ok((shown.response.headers.get('location') ?? '').endsWith('/pricing'), 'to /pricing');
  },
  'sites.page.manage.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await done(expect, rest(h, USER), S.RedirectsSet, { projectId: site.id, from: '/a', to: '/b', permanent: true }, 'a redirect from /a to /b');
    const message = refused(expect, await call(rest(h, USER), S.RedirectsSet, { projectId: site.id, from: '/b', to: '/a', permanent: true }), 'invalid_input', 'a redirect from /b to /a', 'to');
    mentions(expect, message, ['loop'], 'the second is refused as a redirect loop');
  },
  'sites.page.manage.ac6': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/lost']);
    await savePage(h, expect, site, pageOf(site, '/lost').id, { notFound: true, document: web([section(heading('Lost? Try our home page'))]) });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const shown = await open(h, addressOf(live, '/no-such-page'));
    expect.equal(shown.status, 404, 'a not-found status');
    expect.ok(shown.body.includes('Lost? Try our home page'), 'the custom page shows');
  },
  'sites.page.manage.ac7': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    await savePage(h, expect, site, pageOf(site, '/services').id, { path: '/services/plumbing/emergency', document: web([section(heading('Emergency plumbing'))]) });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const shown = await open(h, addressOf(live, '/services/plumbing/emergency'));
    expect.ok(shown.status === 200 && shown.body.includes('Emergency plumbing'), 'the page serves at the nested path');
  },
  'sites.page.manage.ac8': async ({ h, expect }) => {
    const sale = await funnelWith(h, expect, 'Spring sale', ['opt-in', 'offer', 'thank you']);
    const offer = pageOf(sale, 'offer');
    await done(expect, rest(h, USER), S.PageDelete, { projectId: sale.id, pageId: offer.id }, "deleting the step 'offer'");
    expect.equal(order(await getProject(h, expect, sale.id)), ['opt-in', 'thank you'], 'the step is gone');
    await undo(h, expect, sale.id);
    const now = await getProject(h, expect, sale.id);
    expect.equal(pageOf(now, 'offer').path, offer.path, 'the step returns with its path');
    expect.equal(order(now), ['opt-in', 'offer', 'thank you'], "the funnel's order is as before");
  },
} satisfies Bindings;
