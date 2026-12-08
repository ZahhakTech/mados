// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, P, USER, as, hookUrl, jsonOf, lacking, platformFake, receivedAt, scopedKey, type KeyMade } from '../_support/platform.ts';
import { ada, bob, call, clock, done, field, mentions, passTo, poll, refused, withRole } from '../_support/steps.ts';
import { attentionMentions } from '../_support/money.ts';

async function subscribed(h: Harness, expect: Expect, key: KeyMade, events: string[], hook: string) {
  return done(expect, key.driver, P.SubscriptionCreate, { events, url: hookUrl(h, hook) }, `the App subscribing to ${events.join(', ')}`);
}

async function cleanUp(h: Harness, expect: Expect, key: KeyMade, subscriptionId: string | null) {
  if (subscriptionId) await done(expect, key.driver, P.SubscriptionDelete, { id: subscriptionId }, 'deleting the subscription');
  await done(expect, as(h, ADMIN), P.KeyRevoke, { id: key.key.id }, 'revoking the key');
}

const hookName = (step: string) => `${step} ${Date.now()}`;

export const uses: BindingFile['uses'] = {
  'platform.webhook.subscribe.ac1': ['keys.create', 'keys.revoke', 'contacts.create'],
  'platform.webhook.subscribe.ac2': ['keys.create', 'keys.revoke'],
  'platform.webhook.subscribe.ac3': ['keys.create', 'keys.revoke', 'contacts.create', 'contacts.update', 'custom-fields.create', 'custom-fields.list'],
  'platform.webhook.subscribe.ac4': ['keys.create', 'keys.revoke', 'contacts.create', 'needs-attention.list'],
  'platform.webhook.subscribe.ac5': ['keys.create', 'keys.revoke', 'contacts.create'],
  'platform.webhook.subscribe.ac6': ['keys.create', 'keys.revoke', 'contacts.create'],
  'platform.webhook.subscribe.ac7': ['keys.create', 'keys.revoke', 'contacts.create'],
};


export default {
  'platform.webhook.subscribe.ac1': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    const hook = hookName('ac1');
    const sub = await subscribed(h, expect, key, ['contact.created'], hook);
    try {
      const b = await bob(h, expect);
      const got = (await receivedAt(h, hook, 1, 5_000)).filter((r) => r.body.includes(b.id));
      expect.equal(got.length, 1, 'one event for Bob reaches its address within seconds');
      expect.ok(platformFake(h, 'hooks').verify(got[0]!, sub.signingSecret), 'it is signed');
      expect.equal(jsonOf(got[0]!).event, 'contact.created', 'it is a Contact-added event');
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },

  'platform.webhook.subscribe.ac2': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    try {
      const text = refused(expect, await call(key.driver, P.SubscriptionCreate, { events: ['message.received'], url: hookUrl(h, hookName('ac2')) }), 'forbidden', 'subscribing to message-received events');
      mentions(expect, text, ['conversations'], 'the error names the missing scope');
    } finally {
      await cleanUp(h, expect, key, null);
    }
  },

  'platform.webhook.subscribe.ac3': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    const key = await withRole(h, USER, lacking('none', [], { hiddenFields: [budget.key] }), () => scopedKey(h, expect, { contacts: ['view'] }, { who: USER }));
    const hook = hookName('ac3');
    const sub = await subscribed(h, expect, key, ['contact.updated'], hook);
    try {
      await done(expect, as(h, ADMIN), C.ContactUpdate, { id: a.id, city: 'Lyon', fields: { [budget.key]: 5000 } }, "changing Ada's Budget and city");
      const got = (await receivedAt(h, hook, 1)).filter((r) => r.body.includes(a.id));
      expect.ok(got.length >= 1, 'the App receives the change');
      const body = got.map((r) => r.body).join('\n');
      expect.ok(body.includes('Lyon'), 'the event has the city');
      expect.ok(!body.includes(budget.key) && !body.includes('5000'), 'and no Budget value');
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },

  'platform.webhook.subscribe.ac4': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    const hook = hookName('ac4');
    platformFake(h, 'hooks').respond(hook, 500);
    const sub = await subscribed(h, expect, key, ['contact.created'], hook);
    try {
      const b = await bob(h, expect);
      const start = clock(h);
      for (let hour = 1; hour <= 25; hour++) await passTo(h, start + hour * 3_600_000);
      const tries = platformFake(h, 'hooks').received(hook).filter((r) => r.body.includes(b.id));
      expect.ok(tries.length > 1, `delivery is retried, got ${tries.length} attempt(s)`);
      const log = await done(expect, key.driver, P.DeliveryList, { subscriptionId: sub.subscription.id }, 'reading its delivery log');
      const times = log.deliveries.map((d) => Date.parse(d.at)).sort((x, y) => x - y);
      expect.ok(times.length > 1 && (times.at(-1) ?? 0) - (times[0] ?? 0) >= 23 * 3_600_000, `the retries go on for 24 hours: ${JSON.stringify(log.deliveries.map((d) => d.at))}`);
      await attentionMentions(expect, h, ADMIN, ['webhook'], "then the subscription is marked failing, and Needs attention tells Acme's Admins", 'Acme');
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },

  'platform.webhook.subscribe.ac5': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    const hook = hookName('ac5');
    const fake = platformFake(h, 'hooks');
    fake.respond(hook, 'timeout-after-receive');
    const sub = await subscribed(h, expect, key, ['contact.created'], hook);
    try {
      const b = await bob(h, expect);
      expect.equal((await receivedAt(h, hook, 1)).filter((r) => r.body.includes(b.id)).length, 1, 'the App receives the first delivery, which times out');
      fake.respond(hook, 200);
      const start = clock(h);
      for (let hour = 1; hour <= 6 && fake.received(hook).filter((r) => r.body.includes(b.id)).length < 2; hour++) await passTo(h, start + hour * 3_600_000);
      const got = fake.received(hook).filter((r) => r.body.includes(b.id));
      expect.ok(got.length >= 2, `it is retried, got ${got.length} delivery(ies)`);
      expect.equal(new Set(got.map((r) => jsonOf(r).id)).size, 1, 'both deliveries carry the same event id');
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },

  'platform.webhook.subscribe.ac6': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    const hook = hookName('ac6');
    const sub = await subscribed(h, expect, key, ['contact.created'], hook);
    try {
      const birch = await done(expect, as(h, 'Birch Admin', 'Birch'), C.ContactCreate, { firstName: 'Birchy', email: `birchy-${Date.now()}@example.com` }, 'adding a Contact in Birch');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect.equal(platformFake(h, 'hooks').received(hook).filter((r) => r.body.includes(birch.id)).length, 0, 'it receives no event');
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },

  'platform.webhook.subscribe.ac7': async ({ h, expect }) => {
    const key = await scopedKey(h, expect, { contacts: ['view'] });
    const hook = hookName('ac7');
    const sub = await subscribed(h, expect, key, ['contact.created'], hook);
    try {
      for (let i = 0; i < 3; i++) await done(expect, as(h, ADMIN), C.ContactCreate, { firstName: `Logged ${i}`, email: `logged-${i}-${Date.now()}@example.com` }, `adding Contact ${i + 1}`);
      const log = await poll(async () => {
        const page = await done(expect, as(h, ADMIN), P.DeliveryList, { subscriptionId: sub.subscription.id }, 'opening its delivery log');
        return page.deliveries.length >= 3 ? page : null;
      }, 'three deliveries in the log', 10_000);
      for (const d of log.deliveries) expect.ok(d.at && d.result === 'delivered' && d.status === 200, `each attempt shows its time, result and reply code: ${JSON.stringify(d)}`);
    } finally {
      await cleanUp(h, expect, key, sub.subscription.id);
    }
  },
} satisfies Bindings;
