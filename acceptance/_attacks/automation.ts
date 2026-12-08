// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as C from '../contracts/contacts.ts';
import * as P from '../contracts/platform.ts';
import { USER, hookUrl, lacking, receivedAt, scopedKey } from '../_support/platform.ts';
import { ADMIN, ada, rest, withRole } from '../_support/steps.ts';
import { enrol, enrollmentsOf, key, live, manual, settle, sms } from '../_support/workflows.ts';
import { consent, mainNumber } from '../workflows/helpers-actions-a.ts';
import { usd } from '../_support/money.ts';
import { paymentAccount, product } from '../_support/payments.ts';

const HOUR = 3_600_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);

const checks: AttackChecks = {
  async 'a re-entry loop through its own trigger tag'({ h, expect }): Promise<{ settled: string; first: number; later: number }> {
    const tagName = key('loop');
    const [off, on] = [key('off'), key('on')];
    const definition = {
      format: 1,
      triggers: [{ id: key('t'), kind: 'tag.added', options: { tag: tagName }, filter: null, start: off }],
      steps: [
        { id: off, kind: 'tags', action: 'remove', tags: [tagName], next: on },
        { id: on, kind: 'tags', action: 'add', tags: [tagName], next: null },
      ],
      settings: { reentry: true },
    } as never;
    const w = await live(h, expect, `Loop ${tagName}`, definition, { who: ADMIN, type: 'informational:account' });
    try {
      const c = expect.done<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: `Loopy ${tagName}` }), 'a Contact');
      expect.done(await rest(h, ADMIN).call('records.tags.add', { recordId: c.id, tags: [tagName] }), 'tagging the Contact');
      let settled = 'rested';
      const rest1 = async () => {
        await wait(5_000);
        await h.engine?.settle().catch((error: unknown) => {
          settled = String(error).slice(0, 160);
        });
      };
      for (let i = 0; i < 4; i++) await rest1();
      const first = (await enrollmentsOf(h, expect, w.id, c.id, ADMIN)).length;
      for (let i = 0; i < 2; i++) await rest1();
      const later = (await enrollmentsOf(h, expect, w.id, c.id, ADMIN)).length;
      return { settled, first, later };
    } finally {
      await rest(h, ADMIN).call('workflows.delete', { id: w.id });
    }
  },

  async 'a webhook step not safe to repeat whose connection resets'({ h, expect }): Promise<{ taken: number; status: string }> {
    const host = `orders-${key('h')}.example`;
    let taken = 0;
    h.fakes.http.serve(host, () => {
      taken++;
      throw new TypeError('fetch failed: read ECONNRESET');
    });
    const c = await ada(h, expect);
    const step = { id: key('hook'), kind: 'webhook', method: 'POST', url: `https://${host}/orders`, body: { order: 'A-100' }, safeToRepeat: false } as never;
    const w = await live(h, expect, `Order hook ${key('w')}`, manual([step]));
    const e = await enrol(h, expect, w.id, c.id);
    for (let i = 0; i < 8; i++) await h.clock.advance(5_000);
    const rested = await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment to end', USER, 30_000).catch(() => null);
    return { taken, status: rested?.status ?? 'still active' };
  },

  async 'a marketing cap of one a day: two workflow texts'({ h, expect }): Promise<{ texts: number }> {
    expect.done(await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: null, capPerDay: 1 }), 'marketing capped at one a day');
    try {
      const a = await ada(h, expect, { timeZone: 'UTC' });
      const phone = a.phone ?? '';
      await consent(h, expect, a.id, { phone }, 'sms');
      const main = await mainNumber(h, expect);
      const w = await live(h, expect, `Two offers ${key('w')}`, manual([sms('Offer one', main.id), sms('Offer two', main.id)]));
      const mark = h.fakes.sms.sent.length;
      const e = await enrol(h, expect, w.id, a.id);
      await settle(h, expect, e.id);
      await h.clock.advance(60_000);
      await h.clock.advance(60_000);
      return { texts: h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).length };
    } finally {
      await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: null, capPerDay: null });
    }
  },

  async 'a voicemail drop outside the send window'({ h, expect }): Promise<{ waiting: string | null; dropped: number }> {
    const opens = h.clock.now() + 3 * HOUR;
    expect.done(await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: { opens: hhmm(opens), closes: hhmm(opens + 60_000) } }), 'the marketing window shut now (UTC)');
    try {
      const a = await ada(h, expect, { timeZone: 'UTC' });
      const phone = a.phone ?? '';
      await consent(h, expect, a.id, { phone }, 'call');
      const recording = expect.done<{ id: string }>(await rest(h, ADMIN).call('voicemail-drops.recordings.create', { name: `Night ${key('r')}`, script: 'This is Acme with a night offer.' }), 'a recording');
      const main = await mainNumber(h, expect);
      const drop = { id: key('drop'), kind: 'voicemail-drop', channelAccountId: main.id, recordingId: recording.id } as never;
      const w = await live(h, expect, `Night drop ${key('w')}`, manual([drop]));
      const mark = h.fakes.voice.calls.length;
      const e = await enrol(h, expect, w.id, a.id);
      const rested = await settle(h, expect, e.id);
      return { waiting: rested.waitingOn?.kind ?? null, dropped: h.fakes.voice.calls.slice(mark).filter((c) => c.to === phone && c.drop === true).length };
    } finally {
      await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: null });
    }
  },

  async 'an invoice step outside the send window'({ h, expect }): Promise<{ waiting: string | null; emailed: number }> {
    await paymentAccount(h, expect);
    const p = await product(h, expect, { name: 'Coaching', oneTime: usd(200), monthly: null, who: ADMIN });
    const opens = h.clock.now() + 3 * HOUR;
    expect.done(await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: { opens: hhmm(opens), closes: hhmm(opens + 60_000) } }), 'the marketing window shut now (UTC)');
    try {
      const a = await ada(h, expect, { timeZone: 'UTC' });
      const step = { id: key('invoice'), kind: 'invoice', document: 'invoice', items: [{ productId: p.id, name: 'Coaching', unitPrice: usd(200), quantity: 1 }], dueInDays: 7, channels: ['email'] } as never;
      const w = await live(h, expect, `Night invoice ${key('w')}`, manual([step]));
      const mark = h.fakes.email.sent.length;
      const e = await enrol(h, expect, w.id, a.id);
      const rested = await settle(h, expect, e.id);
      return { waiting: rested.waitingOn?.kind ?? null, emailed: h.fakes.email.sent.slice(mark).filter((m) => a.email !== null && m.to.includes(a.email ?? '')).length };
    } finally {
      await rest(h, ADMIN).call('workflows.send-windows.update', { purpose: 'marketing', window: null });
    }
  },

  async "an App's webhook past its Role"({ h, expect }): Promise<{ direct: string; delivered: number; carries: boolean }> {
    const hook = `role-${key('hook')}`;
    const address = `${key('bob')}@private.example`;
    const phone = '+14155550142';
    const role = lacking('none', [], { hiddenFields: ['email', 'phone'], onlyAssigned: true });
    return withRole(h, USER, role, async () => {
      const k = await scopedKey(h, expect, { contacts: ['view'] }, { who: USER });
      const sub = expect.done<{ subscription: { id: string } }>(await k.driver.call(P.SubscriptionCreate.name, { events: ['contact.updated'], url: hookUrl(h, hook) }), 'subscribing to contact.updated');
      try {
        const b = expect.done<{ id: string }>(await rest(h, ADMIN).call(C.ContactCreate.name, { firstName: 'Bobby', email: address, phone }), 'the Admin adding Bob, assigned to no one');
        const direct = await k.driver.call('contacts.get', { id: b.id });
        expect.done(await rest(h, ADMIN).call(C.ContactUpdate.name, { id: b.id, city: 'Lyon' }), 'updating Bob');
        const got = (await receivedAt(h, hook, 1, 10_000)).filter((r) => r.body.includes(b.id));
        return { direct: direct.ok ? 'ok' : direct.error.code, delivered: got.length, carries: got.some((r) => r.body.includes(address) || r.body.includes(phone)) };
      } finally {
        await k.driver.call(P.SubscriptionDelete.name, { id: sub.subscription.id });
      }
    });
  },
};

export default checks;
