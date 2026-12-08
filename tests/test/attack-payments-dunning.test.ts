// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, rest, said, visitor } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, declineFor, emailsTo, passPeriodEnd, person, readSub, subscribe, transactionsOf } from './attack-payments-lifecycle.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const retryDays = async (afterDays: number[], thenCancel: boolean) => ok(await owner().call('payments.settings.update', { retries: { afterDays, thenCancel } }), `retries after ${afterDays.join(', ') || 'no'} days`);
function tries(contactId: string) {
  const fake = h.fakes.payments;
  const original = fake.charge.bind(fake);
  let seen = 0;
  fake.charge = async (charge) => {
    if (charge.customer === contactId) seen++;
    return original(charge);
  };
  return { count: () => seen, stop: () => void (fake.charge = original) };
}
const paidOf = async (contactId: string, subscriptionId: string) => (await transactionsOf(h, contactId)).filter((t) => t.kind === 'payment' && t.subscriptionId === subscriptionId && t.status === 'succeeded');
const cancelNow = (id: string) => owner().call('payments.subscriptions.cancel', { id, at: 'now' });

describe("the Sub-account's own retry days", () => {
  it('regression: retries after 2 and 4 days, then left unpaid: tried at the period end, 2 days on and 4 days on, and never again over the next 40 days', async () => {
    await retryDays([2, 4], false);
    const freya = await person(h, 'Freya', 'Castellanos');
    const { subscription: sub } = await subscribe(h, freya, 45);
    const stop = declineFor(h, freya.id, 99);
    const seen = tries(freya.id);
    try {
      await passPeriodEnd(h, sub.id);
      expect(seen.count()).toBe(1);
      expect((await readSub(h, sub.id)).status).toBe('past-due');
      await h.clock.advance(DAY);
      expect(seen.count()).toBe(1);
      await h.clock.advance(DAY);
      expect(seen.count()).toBe(2);
      await h.clock.advance(2 * DAY);
      expect(seen.count()).toBe(3);
      for (let i = 0; i < 4; i++) await h.clock.advance(10 * DAY);
      expect({ tries: seen.count(), status: (await readSub(h, sub.id)).status, paid: (await paidOf(freya.id, sub.id)).length }).toEqual({ tries: 3, status: 'past-due', paid: 1 });
    } finally {
      seen.stop();
      stop();
      await cancelNow(sub.id);
    }
  });

  it('regression: no retries, then cancel: the first declined renewal is the last try, so the subscription is cancelled, not left past due for good', async () => {
    await retryDays([], true);
    const casimir = await person(h, 'Casimir', 'Ndlovu');
    const { subscription: sub } = await subscribe(h, casimir, 28);
    const stop = declineFor(h, casimir.id, 99);
    try {
      await passPeriodEnd(h, sub.id);
      await h.clock.advance(3 * DAY);
      expect((await readSub(h, sub.id)).status).toBe('cancelled');
    } finally {
      stop();
      await cancelNow(sub.id);
    }
  });

  it('regression: retry days given out of order (5, then 1) are tried a day and five days after the decline, each once', async () => {
    await retryDays([5, 1], true);
    const settings = ok<{ retries: { afterDays: number[] } }>(await owner().call('payments.settings.get', {}), 'reading the settings');
    const isolde = await person(h, 'Isolde', 'Ramaswamy');
    const { subscription: sub } = await subscribe(h, isolde, 32);
    const stop = declineFor(h, isolde.id, 99);
    const seen = tries(isolde.id);
    try {
      await passPeriodEnd(h, sub.id);
      await h.clock.advance(DAY + HOUR);
      const afterOne = seen.count();
      await h.clock.advance(3 * DAY);
      const afterFour = seen.count();
      await h.clock.advance(2 * DAY);
      expect({ kept: settings.retries.afterDays, afterOne, afterFour, afterSix: seen.count(), status: (await readSub(h, sub.id)).status }).toEqual({ kept: [1, 5], afterOne: 2, afterFour: 2, afterSix: 3, status: 'cancelled' });
    } finally {
      seen.stop();
      stop();
      await cancelNow(sub.id);
    }
  });
});

describe('a subscription left unpaid', () => {
  it('regression: paid by hand 70 days later is charged the one renewal that failed, once, and renews a month from the day it was paid', async () => {
    await retryDays([1], false);
    const matthias = await person(h, 'Matthias', 'Oduya');
    const { subscription: sub } = await subscribe(h, matthias, 50);
    const stop = declineFor(h, matthias.id, 2);
    try {
      await passPeriodEnd(h, sub.id);
      await h.clock.advance(DAY + HOUR);
      expect((await readSub(h, sub.id)).status).toBe('past-due');
      for (let i = 0; i < 7; i++) await h.clock.advance(10 * DAY);
      const before = chargesOf(h, matthias.id).length;
      const retried = ok<{ subscription: { status: string; currentPeriodEnd: string }; payment: { amount: { amountMicros: number } } | null }>(await owner().call('payments.subscriptions.retry', { id: sub.id }), 'retrying by hand');
      expect({ status: retried.subscription.status, charged: retried.payment?.amount.amountMicros }).toEqual({ status: 'active', charged: 50_000_000 });
      const daysAhead = Math.round((Date.parse(retried.subscription.currentPeriodEnd) - h.clock.now()) / DAY);
      await h.clock.advance(2 * HOUR);
      await h.clock.advance(2 * DAY);
      const after = await readSub(h, sub.id);
      expect(JSON.stringify({ chargedSince: chargesOf(h, matthias.id).slice(before).map((c) => c.amountMicros / 1e6), periodEndAhead: Date.parse(after.currentPeriodEnd) > h.clock.now(), aMonthFromThePayment: daysAhead >= 28 && daysAhead <= 31 })).toBe(JSON.stringify({ chargedSince: [50], periodEndAhead: true, aMonthFromThePayment: true }));
    } finally {
      stop();
      await cancelNow(sub.id);
    }
  });

  it('regression: a retry by hand of a subscription that owes nothing is refused and charges nothing', async () => {
    const perpetua = await person(h, 'Perpetua', 'Lindgren');
    const { subscription: sub } = await subscribe(h, perpetua, 22);
    const before = chargesOf(h, perpetua.id).length;
    const out = await owner().call('payments.subscriptions.retry', { id: sub.id });
    expect({ code: code(out), charged: chargesOf(h, perpetua.id).length - before }, said(out)).toEqual({ code: 'invalid_input', charged: 0 });
    await cancelNow(sub.id);
  });

  it('cancelled now while past due is never tried again, and a retry by hand of it is refused', async () => {
    await retryDays([1, 3, 5], true);
    const evander = await person(h, 'Evander', 'Kowalczyk');
    const { subscription: sub } = await subscribe(h, evander, 36);
    const stop = declineFor(h, evander.id, 1);
    try {
      await passPeriodEnd(h, sub.id);
      expect((await readSub(h, sub.id)).status).toBe('past-due');
      ok(await cancelNow(sub.id), 'cancelling now');
      const before = chargesOf(h, evander.id).length;
      await h.clock.advance(7 * DAY);
      const retry = await owner().call('payments.subscriptions.retry', { id: sub.id });
      expect({ charged: chargesOf(h, evander.id).length - before, retry: code(retry), status: (await readSub(h, sub.id)).status }).toEqual({ charged: 0, retry: 'invalid_input', status: 'cancelled' });
    } finally {
      stop();
    }
  });

  it('paused while past due is not retried while it is paused', async () => {
    await retryDays([1, 3, 5], false);
    const ottilie = await person(h, 'Ottilie', 'Mbeki');
    const { subscription: sub } = await subscribe(h, ottilie, 27);
    const stop = declineFor(h, ottilie.id, 99);
    const seen = tries(ottilie.id);
    try {
      await passPeriodEnd(h, sub.id);
      const paused = await owner().call('payments.subscriptions.pause', { id: sub.id, action: 'pause' });
      const atPause = seen.count();
      await h.clock.advance(8 * DAY);
      expect({ paused: paused.ok ? 'paused' : code(paused), triesWhilePaused: paused.ok ? seen.count() - atPause : 0 }, said(paused)).toEqual({ paused: paused.ok ? 'paused' : 'invalid_input', triesWhilePaused: 0 });
    } finally {
      seen.stop();
      stop();
      await cancelNow(sub.id);
    }
  });
});

describe('a new card while a try is still out', () => {
  it('a new card saved through the link while a retry by hand has no answer waits for it: the provider settles the first try as paid, and the renewal is paid once, never on both cards', async () => {
    await retryDays([3], false);
    const benedikt = await person(h, 'Benedikt', 'Achebe');
    const { subscription: sub } = await subscribe(h, benedikt, 64);
    const stop = declineFor(h, benedikt.id, 1);
    try {
      await passPeriodEnd(h, sub.id);
      expect((await readSub(h, sub.id)).status).toBe('past-due');
      const before = chargesOf(h, benedikt.id).length;
      h.fakes.payments.behaveNext('timeout-until-settled');
      const retried = await owner().call('payments.subscriptions.retry', { id: sub.id });
      expect(retried.ok, said(retried)).toBe(true);
      expect(chargesOf(h, benedikt.id).length - before).toBe(1);
      const token = (await h.pools.admin.query<{ card_token: string | null }>('SELECT card_token FROM payments.subscriptions WHERE id = $1', [sub.id])).rows[0]?.card_token ?? '';
      expect(token).not.toBe('');
      const confirmed = await visitor(h).call('payments.card-links.confirm', { token, card: 'tok_fake_visa' }, { operationId: randomUUID() });
      expect(confirmed.ok, said(confirmed)).toBe(true);
      await h.engine?.settle();
      await h.clock.advance(2 * 60_000);
      const whileOut = chargesOf(h, benedikt.id).length - before;
      h.fakes.payments.settleUnknown();
      await h.engine?.settle();
      await h.clock.advance(HOUR);
      const paid = await paidOf(benedikt.id, sub.id);
      const after = await readSub(h, sub.id);
      expect({ whileOut, chargedInAll: chargesOf(h, benedikt.id).length - before, paidInAll: paid.map((p) => p.amount.amountMicros / 1e6), status: after.status, periodAhead: Date.parse(after.currentPeriodEnd) > h.clock.now() }).toEqual({
        whileOut: 1,
        chargedInAll: 1,
        paidInAll: [64, 64],
        status: 'active',
        periodAhead: true,
      });
    } finally {
      stop();
      await cancelNow(sub.id);
    }
  });

  it('her failed-payment email carries the card link once per decline, and nothing more is sent once she is paid up', async () => {
    await retryDays([1, 2], false);
    const rosamund = await person(h, 'Rosamund', 'Tchaikovsky');
    const { subscription: sub } = await subscribe(h, rosamund, 31);
    const stop = declineFor(h, rosamund.id, 2);
    try {
      const mark = h.fakes.email.sent.length;
      await passPeriodEnd(h, sub.id);
      await h.clock.advance(DAY + HOUR);
      const failed = emailsTo(h, rosamund.email, mark).filter((m) => /\/cards\//.test(`${m.text ?? ''}${m.html ?? ''}`));
      await h.clock.advance(DAY);
      expect((await readSub(h, sub.id)).status).toBe('active');
      const afterPaid = h.fakes.email.sent.length;
      await h.clock.advance(5 * DAY);
      expect({ failedEmails: failed.length, dunningAfterPaid: emailsTo(h, rosamund.email, afterPaid).filter((m) => /declin|fail|past due|did not go through/i.test(`${m.subject} ${m.text ?? ''}`)).length }).toEqual({ failedEmails: 2, dunningAfterPaid: 0 });
    } finally {
      stop();
      await cancelNow(sub.id);
    }
  });
});
