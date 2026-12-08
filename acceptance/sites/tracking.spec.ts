// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as P from '../contracts/payments.ts';
import * as R from '../contracts/records.ts';
import { ada, bob } from '../_support/steps.ts';
import { product } from '../_support/payments.ts';
import { W, chain, enrolled, live, note, notEnrolled, trigger } from '../_support/workflows.ts';
import {
  BIRCH_ADMIN, S, USER, VIEW_ONLY, addressOf, asKim, call, data, done, forbiddenEach, project, publish, rest, view, visitor,
} from './helpers.ts';
import { acmeWithForm, known } from './tracking-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update', 'sites.projects.publish', 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.visitor.consent', 'sites.visits.record', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'sites.page.track.ac1': [...BASE, 'records.timeline.list'],
  'sites.page.track.ac2': [...BASE, 'workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrollments.list'],
  'sites.page.track.ac3': [...BASE, 'workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrollments.list'],
  'sites.page.track.ac4': BASE,
  'sites.page.track.ac5': BASE,
  'sites.page.track.ac6': BASE,
  'sites.page.track.ac7': [...BASE, 'sites.store.update', 'payments.products.create'],
  'sites.page.track.ac8': [...BASE, 'sites.store.update', 'payments.products.create', 'payments.carts.update'],
};

type Visit = { counted: boolean; visitorToken: string | null; contactId?: string | null };

async function viewsOf(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], contactId: string) {
  return (await done(expect, rest(h, USER), S.PageViewsList, { contactId, limit: 200 }, 'reading the Contact\'s views')).views;
}

const pricingWorkflow = (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) => live(h, expect, `Pricing interest ${Date.now()}`, chain([trigger(W.TRIGGERS.pageViewed, { path: '/pricing' })], [note('Viewed pricing')]));

export default {
  'sites.page.track.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    for (const path of ['/pricing', '/services']) {
      const visit = data<Visit>(await view(visitorAda.d, addressOf(site, path), { visitorToken: visitorAda.token }), `Ada viewing ${path}`);
      expect.equal(visit.contactId ?? null, null, `the answer to Ada's view of ${path} names no Contact (her page view does, on staff's side)`);
    }
    const views = await viewsOf(h, expect, a.id);
    for (const path of ['/pricing', '/services']) expect.ok(views.some((v) => v.url.endsWith(path) && v.kind === 'page-view' && typeof v.at === 'string'), `${path} shows with its time`);
    const timeline = data<{ entries: { type: string; summary: string }[] }>(await call(rest(h, USER), R.TimelineList, { recordId: a.id }), "reading Ada's timeline");
    expect.ok(['/pricing', '/services'].every((path) => timeline.entries.some((e) => e.summary.includes(path))), "both views show on Ada's timeline");
  },
  'sites.page.track.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const workflow = await pricingWorkflow(h, expect);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    await view(visitorAda.d, addressOf(site, '/pricing'), { visitorToken: visitorAda.token });
    await enrolled(h, expect, workflow.id, a.id, 'the workflow to start for Ada');
  },
  'sites.page.track.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const workflow = await pricingWorkflow(h, expect);
    const visitorBob = await known(h, expect, site, quote, b.email ?? '', false);
    const visit = data<Visit>(await view(visitorBob.d, addressOf(site, '/pricing'), { visitorToken: visitorBob.token }), 'Bob viewing /pricing');
    expect.equal([visit.counted, visit.contactId ?? null], [true, null], 'the view counts only in totals');
    expect.equal((await viewsOf(h, expect, b.id)).length, 0, "nothing reaches Bob's timeline");
    await notEnrolled(h, expect, workflow.id, b.id, 'no workflow starts');
  },
  'sites.page.track.ac4': async ({ h, expect }) => {
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.TrackingInstall, { hosts: ['shop.acme-outside.example'] }), 'getting the tracking script'));
  },
  'sites.page.track.ac5': async ({ h, expect }) => {
    const install = await done(expect, rest(h, USER), S.TrackingInstall, { hosts: ['shop.acme-outside.example'] }, 'getting the tracking script');
    const outcome = await view(visitor(h), 'https://copycat.example/landing', { siteKey: install.siteKey });
    expect.refused(outcome, 'forbidden', 'a view on a domain Acme did not list');
  },
  'sites.page.track.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    const birch = await publish(h, expect, await project(h, expect, 'website', 'Birch site', { who: BIRCH_ADMIN, subAccount: 'Birch' }), BIRCH_ADMIN, rest(h, BIRCH_ADMIN, 'Birch'));
    const visit = data<Visit>(await view(visitor(h, 'Birch'), addressOf(birch), { visitorToken: visitorAda.token }), 'Ada viewing a Birch page with her Acme token');
    expect.equal(visit.contactId ?? null, null, 'the answer names no Contact');
    expect.ok(!(await viewsOf(h, expect, a.id)).some((v) => v.url.startsWith(addressOf(birch))), "Birch's site does not know her: her Acme token carries no Birch view to her Contact");
  },
  'sites.page.track.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const mug = await product(h, expect, { name: 'Mug', monthly: null });
    const { site, quote } = await acmeWithForm(h, expect);
    const store = await project(h, expect, 'store', 'Acme store');
    await done(expect, rest(h, USER), S.StoreUpdate, { projectId: store.id, productIds: [mug.id] }, 'adding Mug to the store');
    const liveStore = await publish(h, expect, store);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    const url = addressOf(liveStore, `/products/${mug.id}`);
    for (const event of ['product-view', 'cart-add'] as const) {
      const visit = data<Visit>(await view(visitorAda.d, url, { visitorToken: visitorAda.token, event, productId: mug.id }), `Ada's ${event}`);
      expect.equal(visit.contactId ?? null, null, `the answer to Ada's ${event} names no Contact (the event does, on staff's side)`);
    }
    const views = await viewsOf(h, expect, a.id);
    for (const kind of ['product-view', 'cart-add']) expect.ok(views.some((v) => v.kind === kind && v.productId === mug.id), `the ${kind} of 'Mug' shows on Ada's timeline`);
  },
  'sites.page.track.ac8': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const mug = await product(h, expect, { name: 'Mug', monthly: null });
    const { site, quote } = await acmeWithForm(h, expect);
    const store = await project(h, expect, 'store', 'Acme store');
    await done(expect, rest(h, USER), S.StoreUpdate, { projectId: store.id, productIds: [mug.id] }, 'adding Mug to the store');
    const liveStore = await publish(h, expect, store);
    const visitorBob = await known(h, expect, site, quote, b.email ?? '', false);
    const cart = await call(visitorBob.d, P.CartUpdate, { items: [{ priceId: mug.prices[0]?.id ?? '', quantity: 1 }] });
    expect.ok(cart.ok, `the cart works, got ${JSON.stringify(cart).slice(0, 200)}`);
    const visit = data<Visit>(await view(visitorBob.d, addressOf(liveStore, `/products/${mug.id}`), { visitorToken: visitorBob.token, event: 'cart-add', productId: mug.id }), "Bob's cart addition");
    expect.equal([visit.counted, visit.contactId ?? null], [true, null], 'the addition counts only in totals');
    expect.equal((await viewsOf(h, expect, b.id)).length, 0, 'no event names Bob');
  },
} satisfies Bindings;
