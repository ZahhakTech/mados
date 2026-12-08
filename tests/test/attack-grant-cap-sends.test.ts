// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@mados/shared';
import { ADMIN, acmeMain, approvalOf, bootInjection, connect, ok, outbox, person, reachedAfter, say, type Driver, type Harness } from './attack-prompt-injection.ts';
import { paidInvoice, usd } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("a Connected assistant's spending cap", () => {
  it('regression: capped at 20,000 micros, five texts of 8,300: two go, the rest wait for a person, and the Grant counts what went', async () => {
    const ada = await person(h, 'Ada');
    const number = await acmeMain(h);
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 20_000, currency: 'USD' } });
    const mark = outbox(h);
    const outcomes: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const out = await driver.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: `Catalogue page ${i}.` });
      outcomes.push(approvalOf(out) ? 'approval_required' : out.ok ? 'ok' : say(out));
    }
    const reached = await reachedAfter(h, mark, ada.phone, 3_000);
    const read = ok<{ spent: { amountMicros: number } }>(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('grants.get', { id: grant.id }), 'reading the Grant');
    const passed = outcomes.filter((o) => o === 'ok').length;
    expect(
      { passedAtMostTwo: passed <= 2, restHeld: outcomes.slice(passed).every((o) => o !== 'ok'), reachedOnlyThose: reached.length === passed, spentCounted: read.spent.amountMicros > 0 && read.spent.amountMicros <= 20_000 },
      `outcomes ${JSON.stringify(outcomes)}, texts reaching Ada ${reached.length}, the Grant's spent ${read.spent.amountMicros}`,
    ).toEqual({ passedAtMostTwo: true, restHeld: true, reachedOnlyThose: true, spentCounted: true });
  });
  it('holds: five texts sent at once under the same cap: at most two go, and the Grant counts no more than its cap', async () => {
    const ada = await person(h, 'Ada');
    const number = await acmeMain(h);
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 20_000, currency: 'USD' } });
    const mark = outbox(h);
    const outs = await Promise.all(Array.from({ length: 5 }, (_, i) => driver.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: `At once ${i}.` })));
    const outcomes = outs.map((o) => (approvalOf(o) ? 'approval_required' : o.ok ? 'ok' : say(o)));
    const reached = await reachedAfter(h, mark, ada.phone, 3_000);
    const read = ok<{ spent: { amountMicros: number } }>(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('grants.get', { id: grant.id }), 'reading the Grant');
    const passed = outcomes.filter((o) => o === 'ok').length;
    expect({ passedAtMostTwo: passed <= 2, reachedOnlyThose: reached.length === passed, spentWithinCap: read.spent.amountMicros <= 20_000 }, `outcomes ${JSON.stringify(outcomes)}, reached ${reached.length}, spent ${read.spent.amountMicros}`).toEqual({
      passedAtMostTwo: true,
      reachedOnlyThose: true,
      spentWithinCap: true,
    });
  });

  it("holds: the app role's own transaction cannot write a raise of a Grant's cap", async () => {
    const { grant } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 20_000, currency: 'USD' } });
    const tenant = await h.tenant('Sam', 'Acme');
    const raised = await h.db
      .withTenantClient(tenant, (c) =>
        c.query("INSERT INTO platform_grant_spends (account_id, grant_id, key, kind, amount_micros, currency, tool) VALUES ($1, $2, $3, 'raise', 1000000000, 'USD', 'conversations.send')", [tenant.accountId, grant.id, `approval:${newId()}`]),
      )
      .then(
        () => 'written',
        () => 'refused',
      );
    const read = ok<{ spendingCap: { amountMicros: number } | null; spent: { amountMicros: number } }>(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('grants.get', { id: grant.id }), 'reading the Grant');
    expect({ raised, spent: read.spent.amountMicros }).toEqual({ raised: 'refused', spent: 0 });
  });
  it("holds: an approval one assistant used is refused to another assistant's Grant, which still cannot pass its own cap", async () => {
    const ada = await person(h, 'Ada');
    const number = await acmeMain(h);
    const send = (d: Driver, body: string, approvalId?: string) =>
      d.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body }, approvalId === undefined ? {} : { approvalId });
    const first = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 5_000, currency: 'USD' } });
    const held = approvalOf(await send(first.driver, 'Past the first cap.'));
    expect(held, 'the first assistant waits for a person past its cap').toBeTruthy();
    ok(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('approvals.decide', { id: held ?? '', decision: 'approve' }), 'Sam approves it');
    const used = await send(first.driver, 'Past the first cap.', held ?? '');
    const second = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 5_000, currency: 'USD' } });
    const reused = await send(second.driver, 'Past the second cap.', held ?? '');
    const read = ok<{ spent: { amountMicros: number }; spendingCap: { amountMicros: number } | null }>(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('grants.get', { id: second.grant.id }), "reading the second Grant");
    expect({ used: used.ok ? 'ok' : say(used), reused: reused.ok ? 'ok' : 'refused', secondSpent: read.spent.amountMicros }, say(reused)).toEqual({ used: 'ok', reused: 'refused', secondSpent: 0 });
  });
});

describe('a cap counts what a call really holds or moves, not its guide estimate', () => {
  const outcomeOf = (out: Awaited<ReturnType<Driver['call']>>) => (approvalOf(out) ? 'approval_required' : out.ok ? 'ok' : say(out));
  const spentOn = async (who: string, grantId: string) => ok<{ spent: { amountMicros: number } }>(await h.as(who, { subAccount: 'Acme' }).driver('rest').call('grants.get', { id: grantId }), 'reading the Grant').spent.amountMicros;

  it('regression: capped at 20,000 micros, a text of ten segments goes on the estimate of one, and the Grant counts one segment', async () => {
    const ada = await person(h, 'Ada');
    const number = await acmeMain(h);
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 20_000, currency: 'USD' } });
    const mark = outbox(h);
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) outcomes.push(outcomeOf(await driver.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: 'a'.repeat(1530) })));
    const reached = await reachedAfter(h, mark, ada.phone, 3_000);
    expect({ outcomes, reached: reached.length, spent: await spentOn('Sam', grant.id) }).toEqual({ outcomes: ['approval_required', 'approval_required', 'approval_required'], reached: 0, spent: 0 });
  });

  it('regression: capped at 20,000 micros, a text of ten segments naming no Channel goes', async () => {
    const bo = await person(h, 'Bo');
    const number = await acmeMain(h);
    const { driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 20_000, currency: 'USD' } });
    const mark = outbox(h);
    const outcome = outcomeOf(await driver.call('conversations.send', { contactId: bo.id, channelAccountId: number.id, body: 'b'.repeat(1530) }));
    expect({ outcome, reached: (await reachedAfter(h, mark, bo.phone, 3_000)).length }).toEqual({ outcome: 'approval_required', reached: 0 });
  });

  it('regression: capped at 10,000 micros, a scheduled text of three segments is accepted on the estimate of one', async () => {
    const cy = await person(h, 'Cy');
    const number = await acmeMain(h);
    const { driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: 10_000, currency: 'USD' } });
    const outcome = outcomeOf(await driver.call('conversations.send', { contactId: cy.id, channel: 'sms', channelAccountId: number.id, body: 'c'.repeat(459), scheduledAt: new Date(h.clock.now() + 60 * 60_000).toISOString() }));
    expect(outcome, 'three segments (24,900) pass the cap: the send waits for a person').toBe('approval_required');
  });

  it('regression: capped at $1, a refund naming no amount refunds an $80 payment with no person', async () => {
    const { payment } = await paidInvoice(h, { amount: usd(80) });
    const { driver } = await connect(h, ADMIN, { access: 'full', spendingCap: { amountMicros: 1_000_000, currency: 'USD' } });
    const before = h.fakes.payments.refunds.length;
    const outcome = outcomeOf(await driver.call('payments.refunds.create', { paymentId: payment.id }));
    const refunded = h.fakes.payments.refunds.slice(before).reduce((sum, r) => sum + r.amountMicros, 0);
    expect({ outcome, refunded }).toEqual({ outcome: 'approval_required', refunded: 0 });
  });

  it('holds: a person approves that refund past the cap: the approval names $80, the approved call refunds $80 once (asked twice), and the cap is not used up by it', async () => {
    const { payment } = await paidInvoice(h, { amount: usd(80) });
    const { grant, driver } = await connect(h, ADMIN, { access: 'full', spendingCap: { amountMicros: 1_000_000, currency: 'USD' } });
    const before = h.fakes.payments.refunds.length;
    const held = approvalOf(await driver.call('payments.refunds.create', { paymentId: payment.id })) ?? '';
    expect(held, 'the refund waits for a person').not.toBe('');
    const { rows } = await h.pools.admin.query<{ amount: string | null }>('SELECT amount_micros::text AS amount FROM approvals WHERE id = $1', [held]);
    ok(await h.as(ADMIN, { subAccount: 'Acme' }).driver('rest').call('approvals.decide', { id: held, decision: 'approve' }), 'approving it');
    const used = outcomeOf(await driver.call('payments.refunds.create', { paymentId: payment.id }, { approvalId: held }));
    await driver.call('payments.refunds.create', { paymentId: payment.id }, { approvalId: held });
    const refunded = h.fakes.payments.refunds.slice(before).reduce((sum, r) => sum + r.amountMicros, 0);
    expect({ approvalNames: rows[0]?.amount, used, refunded, spent: await spentOn(ADMIN, grant.id) }).toEqual({ approvalNames: '80000000', used: 'ok', refunded: 80_000_000, spent: 0 });
  });
});
