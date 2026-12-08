// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ATTENTION_TOOLS, CAST_DOMAIN, CAST_SENDER, E, LOG_TOOLS, MARKETING_TOOLS, SENDER_TOOLS, attention, marketingReady, recordOf, sender } from '../_support/email.ts';
import { scopedKey } from '../_support/platform.ts';
import { fake } from '../_support/fakes.ts';
import * as PL from '../contracts/platform.ts';
import { V, USER, without } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, ada, call, cast, done, forbidden, ident, mentions, poll, refused, rest, withRole } from '../_support/steps.ts';

const RECEIPTS_SENDER = 'hello@receipts-acme.example';

const NEWS_SENDER = 'hello@news-acme.example';
const QUEUE_SENDER = 'hello@queue-acme.example';

export const uses: BindingFile['uses'] = {
  'email.sending-health.ac1': [...SENDER_TOOLS, 'email.send'],
  'email.sending-health.ac2': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...LOG_TOOLS, ...ATTENTION_TOOLS, 'contacts.create', 'conversations.send', 'keys.create', 'email.send'],
  'email.sending-health.ac3': [...SENDER_TOOLS],
  'email.sending-health.ac4': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...LOG_TOOLS, 'contacts.create', 'conversations.send'],
  'email.sending-health.ac5': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...LOG_TOOLS, 'contacts.create', 'conversations.send', 'operations.queue.list'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'email.sending-health.ac1': async ({ h, expect }) => {
    const own = await sender(h, expect, RECEIPTS_SENDER);
    const admin = rest(h, ADMIN);
    const mark = h.fakes.email.sent.length;
    const TOTAL = 1000;
    for (let i = 0; i < TOTAL; i += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, TOTAL - i) }, (_, j) =>
          done(expect, admin, E.EmailSend, { to: ident(h, `reader${i + j}@example.com`), from: own.address, subject: 'Your receipt', text: 'Thanks', purpose: 'informational:receipts' }, `receipt ${i + j + 1}`),
        ),
      );
    }
    await h.engine?.settle();
    const taken = await poll(async () => {
      const ours = h.fakes.email.sent.slice(mark).filter((m) => m.from.includes(own.address));
      return ours.length >= TOTAL ? ours : null;
    }, 'the 1,000 receipts handed to the provider', 120_000);
    for (const m of taken.slice(0, 3)) await fake(h, 'email').report(m.id, 'bounced', { bounce: 'permanent-other' });
    for (const m of taken.slice(3, 20)) await fake(h, 'email').report(m.id, 'delivered');
    const health = await poll(async () => {
      const all = await done(expect, rest(h, ADMIN), E.HealthGet, {}, 'opening sending health');
      const d = all.domains.find((x) => x.domainId === own.domainId);
      return d && d.sent >= TOTAL && d.bounceRate > 0 ? d : null;
    }, "the receipts' domain in sending health with its bounces");
    expect.equal(health.sent, TOTAL, 'it counts the 1,000 sent this week');
    expect.ok(Math.abs(health.bounceRate - 3 / TOTAL) < 1e-9, `the bounce rate is 3 in 1,000 (${health.bounceRate})`);
    expect.equal(health.complaintRate, 0, 'no complaints');
    expect.ok(health.deliveryRate > 0 && health.deliveryRate <= 1, `a delivery rate (${health.deliveryRate})`);
    expect.ok(health.limits.bounceRate > health.bounceRate && health.limits.complaintRate > 0, `against the limits (${JSON.stringify(health.limits)})`);
    expect.equal(health.marketing, 'active', 'under the limits, its marketing email goes on');
  },
  'email.sending-health.ac2': async ({ h, expect }) => {
    await sender(h, expect, NEWS_SENDER);
    await marketingReady(h, expect);
    const complainer = `ada.complains.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: complainer });
    const first = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: NEWS_SENDER, subject: 'Offers', body: 'Offers', purpose: 'marketing' }, 'a marketing email');
    await h.engine?.settle();
    const record = await poll(async () => {
      const r = await recordOf(h, expect, complainer, first.id);
      return r.providerId ? r : null;
    }, 'the email handed to the provider', 20_000);
    if (!record.providerId) throw new Error('the email has no provider id');
    await fake(h, 'email').report(record.providerId, 'complained');
    await poll(async () => {
      const health = await done(expect, rest(h, ADMIN), E.HealthGet, {}, 'opening sending health');
      return health.domains.find((d) => d.domain === 'news-acme.example' && d.marketing === 'paused') ?? null;
    }, "Acme's marketing email from news-acme.example paused");

    const app = (await scopedKey(h, expect, { conversations: ['send'], contacts: ['view'] })).driver;
    const to = `ada.health.${Date.now()}@example.com`;
    const b = await ada(h, expect, { email: to });
    const marketing = await done(expect, app, E.EmailSend, { to, contactId: b.id, from: NEWS_SENDER, subject: 'More offers', text: 'Offers', purpose: 'marketing' }, "the App sending Acme's marketing email");
    expect.equal(marketing.status, 'held', "Acme's marketing email is held");
    expect.equal(marketing.blockReason, 'health-paused', 'for its sending health');
    const receipt = await done(expect, app, E.EmailSend, { to, contactId: b.id, from: NEWS_SENDER, subject: 'Your receipt', text: 'Thanks', purpose: 'informational:receipts' }, "the App sending Acme's order receipt");
    expect.ok(receipt.status !== 'held' && receipt.status !== 'blocked' && receipt.status !== 'failed', `its receipt goes (${receipt.status}: ${receipt.statusDetail ?? ''})`);

    const birchFrom = 'hello@birch.example';
    await sender(h, expect, birchFrom, 'Birch');
    await marketingReady(h, expect, 'Birch');
    const zTo = `zygmunt.health.${Date.now()}@example.com`;
    const z = await cast(h, expect, 'Zygmunt', { email: zTo });
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.Send, { contactId: z.id, channel: 'email', from: birchFrom, subject: 'Birch news', body: 'News', purpose: 'marketing' }, "Birch's marketing email");
    const birchRecord = await recordOf(h, expect, zTo, birch.id, BIRCH_ADMIN, 'Birch');
    expect.ok(birchRecord.status !== 'held' && birchRecord.status !== 'blocked', `Birch's email goes (${birchRecord.status})`);

    await attention(h, expect, ADMIN, ['complaint', 'news-acme.example'], "Needs attention in Acme explains why marketing email is paused");
    const items = JSON.stringify(await done(expect, rest(h, ADMIN), PL.NeedsAttentionList, {}, 'reading Needs attention')).toLowerCase();
    expect.ok(/resume|recover|fix|clean|lower/.test(items), 'and how to recover');
  },
  'email.sending-health.ac5': async ({ h, expect }) => {
    await sender(h, expect, QUEUE_SENDER);
    await marketingReady(h, expect);
    const complainer = `ada.queue.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: complainer });
    const subject = `Queue offers ${Date.now().toString(36)}`;
    const first = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: QUEUE_SENDER, subject, body: subject, purpose: 'marketing' }, 'a marketing email');
    await h.engine?.settle();
    const record = await poll(async () => {
      const r = await recordOf(h, expect, complainer, first.id);
      return r.providerId ? r : null;
    }, 'the email handed to the provider', 20_000);
    if (!record.providerId) throw new Error('the email has no provider id');
    await fake(h, 'email').report(record.providerId, 'complained');
    await poll(async () => {
      const health = await done(expect, rest(h, ADMIN), E.HealthGet, {}, 'opening sending health');
      return health.domains.find((d) => d.domain === 'queue-acme.example' && d.marketing === 'paused') ?? null;
    }, "Acme's marketing email from queue-acme.example paused");
    const operator = h.operator('Harbor', { approved: false });
    const acme = h.world.subAccount('Acme').id;
    const queue = await done(expect, operator.driver('internal'), PL.OperationsQueueList, { kind: 'paused-sender', subAccountId: acme, limit: 200 }, 'the Operator opening the operations queue');
    const item = queue.items.find((i) => i.subAccountId === acme && i.channel === 'email');
    expect.ok(item, `Acme's paused marketing email is in the queue: ${JSON.stringify(queue.items).slice(0, 400)}`);
    expect.ok(item?.id && item.providerStatus, `with its ids and status: ${JSON.stringify(item)}`);
    expect.ok(/rate|%|\d\.\d/i.test(JSON.stringify(item)), `and its rates: ${JSON.stringify(item)}`);
    const seen = JSON.stringify(queue).toLowerCase();
    for (const word of [subject.toLowerCase(), complainer.toLowerCase()]) expect.ok(!seen.includes(word), `never the email's content or addresses: found "${word}"`);
  },
  'email.sending-health.ac3': async ({ h, expect }) => {
    await sender(h, expect);
    await withRole(h, USER, without('email', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), E.HealthGet, {}), 'a Role without view in Email opens sending health');
    });
  },
  'email.sending-health.ac4': async ({ h, expect }) => {
    await sender(h, expect);
    await marketingReady(h, expect);
    const address = `ada.complains.${Date.now()}@example.com`;
    const a = await ada(h, expect, { email: address });
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'Offers', body: 'Offers', purpose: 'marketing' }, 'a marketing email');
    const record = await recordOf(h, expect, address, sent.id);
    if (!record.providerId) throw new Error('the email has no provider id');
    await fake(h, 'email').report(record.providerId, 'complained');
    const paused = await poll(async () => {
      const health = await done(expect, rest(h, ADMIN), E.HealthGet, {}, 'opening sending health');
      const row = health.domains.find((d) => d.domain === CAST_DOMAIN);
      return row && row.marketing === 'paused' ? row : null;
    }, "Acme's marketing email paused");
    expect.ok(paused.complaintRate > paused.limits.complaintRate, 'the complaint rate is still over the limit');
    const message = refused(expect, await call(rest(h, ADMIN), E.HealthResume, paused.domainId ? { domainId: paused.domainId } : {}), 'invalid_input', 'they resume marketing email', 'domainId');
    mentions(expect, message, ['complaint'], 'the error names the rate still over the limit');
  },
} satisfies Bindings;
