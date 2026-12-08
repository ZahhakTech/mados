// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as Pay from '../_support/payments.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { W, ada, addTag, bob, done, enrolled, key, notEnrolled, rest, settle, trigger, wait } from '../_support/workflows.ts';
import { handed, listening, publishRefusedAfter, viewOnlyAddsTrigger } from './helpers-triggers.ts';
import { S, addressOf, data, project, publish, view } from '../sites/helpers.ts';
import { acmeWithForm, known } from '../sites/tracking-support.ts';

const T = W.TRIGGERS;
const P = Pay.P;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const TRACKED = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update', 'sites.projects.publish', 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.visitor.consent', 'sites.visits.record', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.store.ac1': [...LISTEN, ...Pay.CHECKOUT_TOOLS, ...Pay.ORDER_READ],
  'workflows.trigger.store.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.store.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'payments.products.create', 'payments.products.delete'],
  'workflows.trigger.store.ac8': [...LISTEN, ...Pay.CHECKOUT_TOOLS, ...Pay.ORDER_READ, 'payments.orders.fulfil'],
  'workflows.trigger.store.ac4': [...LISTEN, ...Pay.CHECKOUT_TOOLS, 'contacts.create'],
  'workflows.trigger.store.ac5': [...LISTEN, ...Pay.CHECKOUT_TOOLS, 'contacts.create'],
  'workflows.trigger.store.ac6': [...LISTEN, ...TRACKED, 'sites.store.update', 'payments.products.create'],
  'workflows.trigger.store.ac7': [...LISTEN, ...TRACKED, 'sites.store.update', 'payments.products.create', 'payments.carts.update'],
  'workflows.trigger.store.ac9': [...LISTEN, ...TRACKED],
};

const HOUR = 60 * 60_000;

async function abandoned(h: Harness, expect: Expect) {
  const reminder = addTag(`reminded ${key('r')}`);
  const wf = await listening(h, expect, 'Cart rescue', trigger(T.checkoutAbandoned, { afterMinutes: 60 }), [wait(1, 'days'), reminder]);
  const mug = await Pay.product(h, expect, { name: `Mug ${key('p')}`, monthly: null });
  await Pay.paymentAccount(h, expect);
  const a = await ada(h, expect);
  if (!a.email) throw new Error('Ada has no email');
  const checkout = await done(expect, Pay.visitor(h), P.CheckoutCreate, { items: [{ priceId: Pay.oneTime(mug).id, quantity: 1 }], customer: { email: a.email } }, 'Ada starts a checkout');
  await h.clock.advance(HOUR + 60_000);
  const e = await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'Cart rescue' once her checkout is left for an hour");
  return { wf, checkout, enrollment: e, reminderStepId: reminder.id };
}

export const pending: BindingFile['pending'] = {};


async function mugInStore(h: Harness, expect: Expect) {
  const mug = await Pay.product(h, expect, { name: `Mug ${key('p')}`, monthly: null });
  const store = await project(h, expect, 'store', `Acme store ${key('s')}`);
  await done(expect, rest(h, 'Sam'), S.StoreUpdate, { projectId: store.id, productIds: [mug.id] }, "adding 'Mug' to the store");
  const live = await publish(h, expect, store);
  return { mug, url: addressOf(live, `/products/${mug.id}`) };
}

type Visit = { counted: boolean; contactId?: string | null };

export default {
  'workflows.trigger.store.ac1': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Order thanks', trigger(T.orderPlaced));
    const mug = await Pay.product(h, expect, { name: `Mug ${key('p')}`, monthly: null });
    const bought = await Pay.buy(h, expect, [{ priceId: Pay.oneTime(mug).id }], { email: `ada-${key('s')}@example.com` });
    const contactId = bought.order ? (await Pay.orderAsStaff(h, expect, bought.order.id)).contactId : null;
    if (!bought.order || !contactId) throw new Error('the order names no Contact');
    const e = await enrolled(h, expect, wf.id, contactId, 'Ada enrolled by her order');
    await handed(h, expect, e.id, [mug.id, bought.order.id], "the order's items");
  },

  'workflows.trigger.store.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Order thanks', trigger(T.orderPlaced));
  },

  'workflows.trigger.store.ac3': async ({ h, expect }) => {
    const mug = await Pay.product(h, expect, { name: `Mug ${key('p')}`, monthly: null });
    await publishRefusedAfter(h, expect, 'Order thanks', trigger(T.orderPlaced, { productId: mug.id }), async () => {
      await done(expect, rest(h, Pay.OWNER), P.ProductDelete, { id: mug.id }, 'deleting the product');
    });
  },

  'workflows.trigger.store.ac4': async ({ h, expect }) => {
    const { enrollment } = await abandoned(h, expect);
    expect.equal(enrollment.record?.kind, 'contact', 'Ada, a Contact, is enrolled');
  },

  'workflows.trigger.store.ac5': async ({ h, expect }) => {
    const { checkout, enrollment, reminderStepId } = await abandoned(h, expect);
    await done(expect, Pay.visitor(h), P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD }, 'Ada places that order');
    const ended = await settle(h, expect, enrollment.id, (x) => x.status !== 'active', 'her Enrollment to end');
    expect.equal(ended.status, 'ended', 'her Enrollment ends');
    expect.ok(/order placed/i.test(ended.endReason ?? ''), `with the reason 'order placed', got ${ended.endReason}`);
    await h.clock.advance(25 * HOUR);
    const after = await settle(h, expect, enrollment.id);
    expect.ok(!after.log.some((l) => l.stepId === reminderStepId), 'no further reminder goes');
  },

  'workflows.trigger.store.ac8': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Shipped', trigger(T.orderFulfilled));
    const mug = await Pay.product(h, expect, { name: `Mug ${key('p')}`, monthly: null });
    const bought = await Pay.buy(h, expect, [{ priceId: Pay.oneTime(mug).id }], { email: `ada-${key('s')}@example.com` });
    const order = await Pay.orderAsStaff(h, expect, bought.order?.id);
    if (!order.contactId) throw new Error('the order names no Contact');
    await done(expect, rest(h, Pay.OWNER), P.OrderFulfil, { id: order.id, lines: order.lines.map((l) => ({ lineId: l.id, quantity: l.quantity })) }, "Ada's order is fulfilled");
    await enrolled(h, expect, wf.id, order.contactId, 'Ada enrolled by the fulfilment');
  },
  'workflows.trigger.store.ac6': async ({ h, expect }) => {
    const wf = await listening(h, expect, `Browse follow-up ${key('w')}`, trigger(T.cartAdded, {}));
    const a = await ada(h, expect);
    const { mug, url } = await mugInStore(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    expect.done(await view(visitorAda.d, url, { visitorToken: visitorAda.token, event: 'cart-add', productId: mug.id }), "Ada adds 'Mug' to her cart");
    await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'Browse follow-up'");
  },
  'workflows.trigger.store.ac7': async ({ h, expect }) => {
    const wf = await listening(h, expect, `Browse follow-up ${key('w')}`, trigger(T.cartAdded, {}));
    const b = await bob(h, expect);
    const { mug, url } = await mugInStore(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const visitorBob = await known(h, expect, site, quote, b.email ?? '', false);
    const visit = data<Visit>(await view(visitorBob.d, url, { visitorToken: visitorBob.token, event: 'cart-add', productId: mug.id }), "Bob adds 'Mug' to his cart");
    expect.equal([visit.counted, visit.contactId ?? null], [true, null], 'no event names Bob: the addition counts only in totals');
    const events = (await done(expect, rest(h, 'Sam'), S.PageViewsList, { contactId: b.id, limit: 200 }, "reading Bob's tracked events")).views;
    expect.equal(events.length, 0, 'no event is recorded for Bob');
    await notEnrolled(h, expect, wf.id, b.id, "Bob is not enrolled in 'Browse follow-up'");
  },
  'workflows.trigger.store.ac9': async ({ h, expect }) => {
    const wf = await listening(h, expect, `Pricing interest ${key('w')}`, trigger(T.pageViewed, { path: '/pricing' }));
    const a = await ada(h, expect);
    const { site, quote } = await acmeWithForm(h, expect);
    const visitorAda = await known(h, expect, site, quote, a.email ?? '', true);
    expect.done(await view(visitorAda.d, addressOf(site, '/pricing'), { visitorToken: visitorAda.token }), 'Ada views /pricing');
    await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'Pricing interest'");
  },
} satisfies Bindings;
