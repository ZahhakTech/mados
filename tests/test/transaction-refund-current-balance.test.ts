// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ok, usd } from './attack-payments.ts';
import { bootLifecycle } from './attack-payments-lifecycle.ts';
import { feeOff, invoiceOf, owner, payAsShown, refundedSince, setFee } from './attack-payments-processing-fees.ts';

let h: Harness;
beforeAll(async () => { h = await bootLifecycle(); }, 600_000);
afterAll(async () => { await h?.close(); });

it('offers the fee-inclusive balance, then withholds Refund when another staff member has refunded the payment since the list loaded', async () => {
  await setFee(h, { basisPoints: 290, flat: usd(0.3) });
  const invoice = await invoiceOf(h, usd(100));
  const { payment } = await payAsShown(h, invoice);
  await feeOff(h);
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const viewer = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const list = browser.path('Acme', 'payments?type=transactions');
  const rowId = `transaction-row-${payment.id}`;
  const refundsBefore = h.fakes.payments.refunds.length;
  try {
    await viewer.goto(list);
    const staleRow = viewer.getByTestId(rowId);
    await staleRow.waitFor({ state: 'visible' });
    await page.goto(list);
    await page.getByTestId(rowId).getByText('$103.20', { exact: true }).first().click();
    await page.getByTestId('transaction-refund').click();
    const offer = page.getByTestId('refund-submit');
    await offer.waitFor({ state: 'visible' });
    expect(await offer.textContent()).toBe('Refund $103.20 (includes $3.20 processing fee)');
    expect(refundedSince(h, refundsBefore)).toEqual([]);
    ok(await owner(h).call('payments.refunds.create', { paymentId: payment.id }), 'another staff member refunds the full fake payment');
    expect(refundedSince(h, refundsBefore)).toEqual([103_200_000]);
    await staleRow.getByText('$103.20', { exact: true }).first().click();
    const remaining = viewer.getByTestId('transaction-left');
    await remaining.getByText('$0.00', { exact: true }).waitFor({ state: 'visible' });
    expect(await viewer.getByTestId('transaction-refund').count()).toBe(0);
    expect(refundedSince(h, refundsBefore)).toEqual([103_200_000]);
  } finally {
    await Promise.all([page.close(), viewer.close()]);
  }
}, 120_000);
