// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import {
  AGENCY,
  CARD_1881,
  DAY,
  JUNIPER,
  OWNER,
  STUDIO,
  billing,
  call,
  chargesSince,
  code,
  declineNext,
  invoices,
  lastEntryOf,
  ok,
  onPlan,
  passPeriod,
  passTo,
  suspend,
  touch,
  withHarness,
  withoutCard,
} from './attack-billing.ts';
import { asRole } from './attack-phone.ts';

describe('Plan limits', () => {
  it("regression: resuming a paused Sub-account takes the Account past its Plan's Sub-account limit", async () => {
    await withHarness(async (h) => {
      await onPlan(h, STUDIO);
      const cedar = h.world.subAccount('Cedar').id;
      ok(await call(h, OWNER, null, 'clients.pause', { id: cedar }), 'pausing Cedar');
      ok(await call(h, OWNER, null, 'clients.create', { name: 'Delta', timeZone: 'America/New_York' }), 'Delta makes 3 open');
      ok(await call(h, OWNER, null, 'clients.create', { name: 'Echo', timeZone: 'America/New_York' }), 'Echo makes 4 open');
      expect(code(await call(h, OWNER, null, 'clients.resume', { id: cedar })), 'resuming Cedar as a fifth').toBe('invalid_input');
    });
  });
});

describe('active Sub-accounts', () => {
  it("regression: a User's own preferences, saved from a Sub-account's session, make that Sub-account active and billable", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      await passPeriod(h);
      ok(await call(h, 'Birch Admin', 'Birch', 'users.preferences.set', { language: 'fr' }), 'Birch Admin sets their language');
      await h.clock.advance(1_000);
      const active = ok<{ subAccounts: { name: string; firstActivity: string }[] }>(await call(h, OWNER, null, 'billing.active.list', {}), 'the active list');
      expect(active.subAccounts, 'nothing was written in Birch').toEqual([]);
    });
  });

  it("regression: a Sub-account active in the billing period cannot be handed over, and once moved it would leave the old Account's active list", async () => {
    await withHarness(async (h) => {
      await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [h.world.account('Juniper').id]);
      await onPlan(h, AGENCY);
      await touch(h, 'Cedar');
      const offer = ok<{ id: string }>(await call(h, OWNER, null, 'handovers.start', { subAccountId: h.world.subAccount('Cedar').id, toAccountId: h.world.account('Juniper').id }), 'Harbor offers Cedar');
      const accepted = await call(h, JUNIPER, null, 'handovers.accept', { id: offer.id });
      expect(accepted.ok ? 'ok' : accepted.error.message, 'Juniper accepts Cedar').toBe('ok');
      const active = ok<{ subAccounts: { name: string }[] }>(await call(h, OWNER, null, 'billing.active.list', {}), "Harbor's active list");
      expect(active.subAccounts.map((s) => s.name), "Cedar's work this period stays in Harbor's books").toEqual(['Cedar']);
    });
  });
});

describe('dunning', () => {
  it('regression: a new card added while two invoices are open pays only the oldest, and the Account stays suspended', async () => {
    await withHarness(async (h) => {
      await suspend(h);
      const b = await billing(h);
      declineNext(h);
      await passTo(h, Date.parse(b.currentPeriodEnd ?? '') + 1_000);
      expect((await invoices(h)).filter((i) => i.status === 'open').length, 'one invoice is open: nothing is renewed while suspended').toBe(1);
      h.fakes.payments.failNext({ code: 'card_declined', message: 'Your card was declined.' }, 0);
      const out = ok<{ billing: { status: string; suspended: boolean; openInvoiceId: string | null } }>(await call(h, OWNER, null, 'billing.payment-methods.set', { token: CARD_1881 }), 'the Owner adds a new card');
      expect([out.billing.status, out.billing.suspended, out.billing.openInvoiceId], 'Harbor is paid up and working').toEqual(['active', false, null]);
    });
  });

  it('regression: an unpaid invoice is forgotten once the Plan ends: started again, the Account works while it stays open, never tried again or suspended for', async () => {
    await withHarness(async (h) => {
      const unpaid = await suspend(h);
      ok(await call(h, OWNER, null, 'billing.subscription.cancel', {}), 'the Owner cancels');
      await passTo(h, Date.parse((await billing(h)).currentPeriodEnd ?? '') + 1_000);
      ok(await call(h, OWNER, null, 'billing.subscription.start', { planId: AGENCY }), 'the Owner starts the Plan again');
      await passTo(h, h.clock.now() + 20 * DAY);
      const later = await billing(h);
      const old = (await invoices(h)).find((i) => i.id === unpaid);
      expect({ paid: old?.status === 'paid', suspended: later.suspended }, 'the old invoice is paid, or Harbor is suspended until it is').not.toEqual({ paid: false, suspended: false });
    });
  });
});

describe('the card on file', () => {
  it("regression: a Wallet top-up is charged with no card on file: top-ups do not use billing's card", async () => {
    await withHarness(async (h) => {
      await withoutCard(h);
      expect((await billing(h)).card, 'Harbor has no card on file').toBeNull();
      const mark = h.fakes.payments.sent.length;
      const topUp = await call(h, OWNER, null, 'wallet.topups.create', { amount: { amountMicros: 50_000_000, currency: 'USD' } });
      expect([code(topUp), chargesSince(h, mark).length], 'refused, and nothing is charged').toEqual(['invalid_input', 0]);
      expect(topUp.ok ? '' : topUp.error.message, 'the refusal says to add a card').toMatch(/card/i);
    });
  });
});

describe('cancelling', () => {
  it('regression: a cancel cannot be undone before the period ends once the card was replaced, or anything else in billing changed', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      ok(await call(h, OWNER, null, 'billing.subscription.cancel', {}), 'the Owner cancels');
      ok(await call(h, OWNER, null, 'billing.payment-methods.set', { token: CARD_1881 }), 'and replaces the card');
      const undone = await call(h, OWNER, null, 'activity-log.undo', { entryId: await lastEntryOf(h, 'Harbor', 'billing.subscription.cancel') });
      expect(undone.ok ? 'ok' : undone.error.message, 'the Owner undoes the cancel').toBe('ok');
      expect((await billing(h)).cancelAt, 'the Plan renews').toBeNull();
    });
  });
});

describe('invoices', () => {
  it("regression: two Accounts' invoices from us carry the same number", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      await onPlan(h, STUDIO, 'Juniper');
      const numbers = [...(await invoices(h)), ...(await invoices(h, 'Juniper'))].map((i) => i.number);
      expect(new Set(numbers).size, numbers.join(', ')).toBe(numbers.length);
    });
  });
});

describe('who sees billing', () => {
  it('regression: activity-log.list shows the Plan and the card to Account staff whose Role has no view in Billing', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      ok(await call(h, OWNER, null, 'billing.payment-methods.set', { token: CARD_1881 }), 'a new card');
      await asRole(h, 'Sam', { rights: { contacts: ['view'], settings: ['view', 'manage-settings'] } }, async () => {
        expect(code(await call(h, 'Sam', null, 'billing.get', {})), 'billing is not for Sam').toBe('forbidden');
        const log = JSON.stringify(ok(await call(h, 'Sam', null, 'activity-log.list', {}), 'Sam reads the Activity log'));
        expect(log.includes('1881') || log.includes('billing-subscription'), 'nothing of the Plan or the card').toBe(false);
      });
    });
  });
});
