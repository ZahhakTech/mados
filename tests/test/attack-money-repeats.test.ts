// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Route } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, code, ok, rest, usd } from './attack-payments.ts';
import { bootLifecycle } from './attack-payments-lifecycle.ts';
import { invoiceOf, payAsShown, refundedSince } from './attack-payments-processing-fees.ts';

const LONG = 5 * 60_000;
const WAIT = 30_000;
const BILLING_CARD = 'fake_pm_visa_4242';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const harbor = () => rest(h, OWNER, null);

const topUpChargesSince = (mark: number): number => h.fakes.payments.sent.slice(mark).filter((c) => (c.idempotencyKey ?? '').includes('topup:')).length;

async function cardOnFile(): Promise<void> {
  ok(await harbor().call('billing.payment-methods.set', { token: BILLING_CARD }), "saving Harbor's billing card");
}

async function openInvoice(totalMicros: number): Promise<{ id: string; number: string }> {
  const accountId = h.world.account('Harbor').id;
  const { rows } = await h.pools.migrator.query<{ n: number; details: unknown; prefix: string }>(
    'UPDATE billing.accounts SET next_number = next_number + 1 WHERE account_id = $1 RETURNING next_number - 1 AS n, details, invoice_prefix AS prefix',
    [accountId],
  );
  const row = rows[0];
  if (!row) throw new Error('Harbor has no billing row');
  const at = new Date(h.clock.now());
  const id = randomUUID();
  const number = `${row.prefix}-${String(row.n).padStart(4, '0')}`;
  const amount = { amountMicros: totalMicros, currency: 'USD' };
  await h.pools.migrator.query(
    `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency,
                                   subtotal_micros, tax_micros, total_micros, billed_to, attempts, first_failed_at)
     VALUES ($1, $2, $3, 'last', 'open', $4, $5, $5, $6, 'USD', $7, 0, $7, $8, $9, $5)`,
    [
      accountId,
      id,
      number,
      new Date(at.getTime() - 30 * 86_400_000),
      at,
      JSON.stringify([{ kind: 'extra', description: 'An extra active Sub-account', amount, subAccountId: null, usage: null }]),
      totalMicros,
      JSON.stringify(row.details),
      JSON.stringify([{ at: at.toISOString(), outcome: 'declined', reason: 'Your card was declined.' }]),
    ],
  );
  return { id, number };
}

describe('asked again under a new operation while the provider has not answered the first', () => {
  beforeAll(async () => {
    await cardOnFile();
  }, LONG);

  it('regression: a Wallet top-up asked again under a new operation id while the first charge has no answer is refused, and the card is charged once; once answered, a second top-up on purpose goes', async () => {
    const mark = h.fakes.payments.sent.length;
    const first = randomUUID();
    h.fakes.payments.behaveNext('timeout-until-settled');
    const asked = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: first });
    const again = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: randomUUID() });
    const whileUnanswered = { first: code(asked), again: code(again), charges: topUpChargesSince(mark) };
    h.fakes.payments.settleUnknown();
    const settled = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: first });
    const another = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: randomUUID() });
    expect({ whileUnanswered, settled: code(settled), another: code(another), charges: topUpChargesSince(mark) }).toEqual({
      whileUnanswered: { first: 'operation_in_progress', again: 'operation_in_progress', charges: 1 },
      settled: 'ok',
      another: 'ok',
      charges: 2,
    });
  }, LONG);

  it('regression: a Wallet top-up asked again from a reloaded page 16 minutes on, while the first charge still has no answer, charges the card once; the Wallet shows it waiting, a second top-up on purpose goes, and checking on the first under its own operation posts it', async () => {
    const mark = h.fakes.payments.sent.length;
    h.fakes.payments.behaveNext('timeout-until-settled');
    const first = randomUUID();
    const asked = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: first });
    await h.clock.advance(16 * 60_000);
    const shown = await harbor().call('wallet.get', {});
    const listed = shown.ok ? ((shown.data as { account?: { topUpsWaiting?: { id: string; amount: unknown; operationId: string | null }[] } } | undefined)?.account?.topUpsWaiting ?? []) : [];
    const again = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: randomUUID() });
    const otherAmount = await harbor().call('wallet.topups.create', { amount: usd(40) }, { operationId: randomUUID() });
    const whileUnanswered = {
      first: code(asked),
      waiting: listed.map((w) => ({ amount: w.amount, operationId: w.operationId })),
      again: code(again),
      otherAmount: code(otherAmount),
      charges: topUpChargesSince(mark),
    };
    const second = await harbor().call('wallet.topups.create', { amount: usd(25), another: true }, { operationId: randomUUID() });
    const onPurpose = { second: code(second), charges: topUpChargesSince(mark) };
    h.fakes.payments.settleUnknown();
    const checked = await harbor().call('wallet.topups.create', { amount: usd(25) }, { operationId: listed[0]?.operationId ?? randomUUID() });
    const idOf = (r: typeof second) => (r.ok ? (r.data as { topUp?: { id: string } } | undefined)?.topUp?.id : undefined);
    expect({ whileUnanswered, onPurpose, checked: code(checked), checkedIsFirst: idOf(checked) === listed[0]?.id, charges: topUpChargesSince(mark), twoTopUps: new Set([idOf(second), idOf(checked)]).size }).toEqual({
      whileUnanswered: { first: 'operation_in_progress', waiting: [{ amount: usd(25), operationId: first }], again: 'operation_in_progress', otherAmount: 'operation_in_progress', charges: 1 },
      onPurpose: { second: 'ok', charges: 2 },
      checked: 'ok',
      checkedIsFirst: true,
      charges: 2,
      twoTopUps: 2,
    });
  }, LONG);

  it("regression: Pay now on an open invoice of ours, asked again under a new operation id while the first charge has no answer, charges the card once, and the invoice ends paid by that charge", async () => {
    const invoice = await openInvoice(7_000_000);
    const charges = () => h.fakes.payments.sent.filter((c) => c.description === `Invoice ${invoice.number}`).length;
    h.fakes.payments.behaveNext('timeout-until-settled');
    const asked = await harbor().call('billing.invoices.pay', { id: invoice.id }, { operationId: randomUUID() });
    const again = await harbor().call('billing.invoices.pay', { id: invoice.id }, { operationId: randomUUID() });
    const whileUnanswered = { first: code(asked), again: code(again), charges: charges() };
    h.fakes.payments.settleUnknown();
    const after = await harbor().call('billing.invoices.pay', { id: invoice.id }, { operationId: randomUUID() });
    const { rows } = await h.pools.migrator.query<{ status: string }>('SELECT status FROM billing.invoices WHERE id = $1', [invoice.id]);
    expect({ whileUnanswered, after: code(after), status: rows[0]?.status, charges: charges() }).toEqual({
      whileUnanswered: { first: 'operation_in_progress', again: 'operation_in_progress', charges: 1 },
      after: 'ok',
      status: 'paid',
      charges: 1,
    });
  }, LONG);
});

describe('the same button pressed again after its answer was lost on the way back', () => {
  function loseFirstAnswer(asked: string[]): (route: Route) => Promise<void> {
    let lost = false;
    return async (route) => {
      asked.push(route.request().headers()['operation-id'] ?? '');
      if (lost) return route.continue();
      lost = true;
      await route.fetch();
      await route.abort('connectionreset');
    };
  }

  it('regression: a partial refund pressed again after its answer was lost refunds once, under the one Operation id', async () => {
    const invoice = await invoiceOf(h, usd(100), {}, 'Acme', `Crown fitting ${randomUUID().slice(0, 4)}`);
    const { payment } = await payAsShown(h, invoice);
    const browser = await h.browser();
    const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
    const asked: string[] = [];
    const mark = h.fakes.payments.refunds.length;
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.route('**/api/payments/refunds/create', loseFirstAnswer(asked));
      await page.goto(browser.path('Acme', 'payments?type=transactions'));
      const row = page.getByTestId(`transaction-row-${payment.id}`);
      await row.waitFor({ state: 'visible', timeout: WAIT });
      await row.locator('td').filter({ hasText: '100.00' }).first().click();
      await page.getByTestId('transaction-refund').click({ timeout: WAIT });
      const dialog = page.getByTestId('refund-dialog');
      await dialog.locator('#refund-amount').fill('40', { timeout: WAIT });
      const submit = dialog.getByTestId('refund-submit');
      await submit.click({ timeout: WAIT });
      await expect.poll(() => asked.length, { timeout: WAIT }).toBe(1);
      await expect.poll(() => submit.isEnabled(), { timeout: WAIT }).toBe(true);
      await submit.click({ timeout: WAIT });
      await dialog.waitFor({ state: 'hidden', timeout: WAIT });
      expect({ refunded: refundedSince(h, mark), calls: asked.length, operations: new Set(asked).size }).toEqual({ refunded: [40_000_000], calls: 2, operations: 1 });
    } finally {
      await page.close();
    }
  }, LONG);

  it("regression: the Wallet page opened afresh shows a top-up still waiting for the card's answer; a second top-up is made only when chosen, and not chosen again unasked; Check on it posts the first's one charge", async () => {
    await cardOnFile();
    const mark = h.fakes.payments.sent.length;
    h.fakes.payments.behaveNext('timeout-until-settled');
    const operationId = randomUUID();
    const asked = await harbor().call('wallet.topups.create', { amount: usd(30) }, { operationId });
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/agency/wallet');
      const waiting = page.getByTestId('top-up-waiting');
      await waiting.waitFor({ state: 'visible', timeout: WAIT });
      const shown = await waiting.innerText();
      const dialog = page.getByTestId('top-up');
      await page.getByTestId('top-up-open').click({ timeout: WAIT });
      await dialog.getByTestId('top-up-another').click({ timeout: WAIT });
      await dialog.getByTestId('top-up-submit').click({ timeout: WAIT });
      await dialog.waitFor({ state: 'hidden', timeout: WAIT });
      const afterSecond = topUpChargesSince(mark);
      await page.getByTestId('top-up-open').click({ timeout: WAIT });
      const chosenAgain = await dialog.getByTestId('top-up-another').getAttribute('data-state', { timeout: WAIT });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: WAIT });
      h.fakes.payments.settleUnknown();
      await waiting.getByTestId('top-up-check').click({ timeout: WAIT });
      await waiting.waitFor({ state: 'hidden', timeout: WAIT });
      expect({ first: code(asked), shown: shown.includes('30.00'), afterSecond, chosenAgain, charges: topUpChargesSince(mark) }).toEqual({
        first: 'operation_in_progress',
        shown: true,
        afterSecond: 2,
        chosenAgain: 'unchecked',
        charges: 2,
      });
    } finally {
      await page.close();
      h.fakes.payments.settleUnknown();
      await harbor().call('wallet.topups.create', { amount: usd(30) }, { operationId });
    }
  }, LONG);

  it('regression: a Wallet top-up pressed again after its answer was lost charges the card once, under the one Operation id', async () => {
    await cardOnFile();
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    const asked: string[] = [];
    const mark = h.fakes.payments.sent.length;
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.route('**/api/wallet/topups/create', loseFirstAnswer(asked));
      await page.goto('/agency/wallet?topUp=1');
      const dialog = page.getByTestId('top-up');
      const submit = dialog.getByTestId('top-up-submit');
      await submit.click({ timeout: WAIT });
      await expect.poll(() => asked.length, { timeout: WAIT }).toBe(1);
      await expect.poll(() => submit.isEnabled(), { timeout: WAIT }).toBe(true);
      await submit.click({ timeout: WAIT });
      await dialog.waitFor({ state: 'hidden', timeout: WAIT });
      expect({ charges: topUpChargesSince(mark), calls: asked.length, operations: new Set(asked).size }).toEqual({ charges: 1, calls: 2, operations: 1 });
    } finally {
      await page.close();
    }
  }, LONG);
});
