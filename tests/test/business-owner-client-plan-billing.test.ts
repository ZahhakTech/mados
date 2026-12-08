// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { paidPlan, subscriptionOf } from './reseller-plan-fixture.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await paidPlan(h, { first: 'Acme', second: 'Birch' });
}, 240_000);
afterAll(async () => { await h?.close(); });

it('shows the business plan to an ordinary workspace Admin without offering its cancellation or the agency platform subscription', async () => {
  const page = await (await h.browser()).page({ as: 'Acme Admin', subAccount: 'Acme' });
  try {
    await page.goto('/s/' + h.world.subAccount('Acme').id + '/settings/billing');
    const summary = page.getByTestId('client-plan-billing');
    await summary.waitFor({ timeout: 15_000 });
    expect(await summary.innerText()).toContain('Pro');
    expect(await page.getByTestId('client-plan-cancel-open').count()).toBe(0);
    expect(await page.getByTestId('billing-cancel-open').count()).toBe(0);
  } finally {
    await page.close();
  }
}, 60_000);

it('lets a workspace Owner review and cancel its paid Client plan on a phone, with effect only at period end', async () => {
  const before = await subscriptionOf(h, 'Acme');
  const other = await subscriptionOf(h, 'Birch');
  expect(before?.status).toBe('active');
  expect(before?.currentPeriodEnd).toBeTruthy();
  const page = await (await h.browser()).page({ as: 'Acme Owner', subAccount: 'Acme' });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/s/' + h.world.subAccount('Acme').id + '/settings/billing');
    const summary = page.getByTestId('client-plan-billing');
    await summary.waitFor({ timeout: 15_000 });
    expect(await summary.innerText()).toContain('Pro');
    expect(await summary.innerText()).toMatch(/\$99(?:\.00)?/);
    await page.getByTestId('client-plan-cancel-open').click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    expect((await subscriptionOf(h, 'Acme'))?.cancelAt).toBeNull();
    await dialog.getByTestId('client-plan-cancel-confirm').click();
    await expect.poll(async () => (await subscriptionOf(h, 'Acme'))?.status).toBe('cancelling');
    expect((await subscriptionOf(h, 'Acme'))?.cancelAt).toBe(before?.currentPeriodEnd);
    expect(await subscriptionOf(h, 'Birch')).toEqual(other);
    await page.reload();
    await summary.waitFor();
    expect(await summary.innerText()).toMatch(/cancel|ending|ends/i);
    expect(await page.getByTestId('client-plan-cancel-open').count()).toBe(0);
  } finally {
    await page.close();
  }
}, 90_000);
