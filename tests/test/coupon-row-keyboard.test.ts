// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootPayments, ok, rest } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => { h = await bootPayments(); }, 120_000);
afterAll(async () => { await h?.close(); });

it('the focused Active switch changes only its coupon once, and the row opens its editor', async () => {
  const owner = rest(h);
  for (const code of ['STUDIOAPRIL', 'STUDIOMAY']) ok(await owner.call('payments.coupons.create', { code, percentOffBps: 500 }), 'create ' + code);
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const updates: unknown[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/api/payments/coupons/update')) updates.push(req.postDataJSON()); });
  try {
    await page.goto(browser.path('Acme', 'payments?type=coupons'));
    const toggle = page.getByTestId('coupon-active-STUDIOAPRIL');
    const other = page.getByTestId('coupon-active-STUDIOMAY');
    const row = page.getByTestId('coupon-row-STUDIOAPRIL');
    const dialog = page.getByTestId('coupon-dialog');
    await toggle.waitFor();
    expect(await toggle.getAttribute('aria-checked')).toBe('true');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false');
    const saved = ok<{ coupons: { code: string; active: boolean }[] }>(await owner.call('payments.coupons.list', {}), 'reload both coupon states').coupons;
    expect(saved.filter(c => c.code.startsWith('STUDIO')).map(c => [c.code, c.active]).sort()).toEqual([['STUDIOAPRIL', false], ['STUDIOMAY', true]]);
    expect(updates).toHaveLength(1);
    expect(await other.getAttribute('aria-checked')).toBe('true');
    expect(await page.locator('[data-testid="coupon-active-STUDIOAPRIL"]:focus').count()).toBe(1);
    expect(await dialog.count()).toBe(0);

    await row.focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    expect(await dialog.getByTestId('coupon-code').inputValue()).toBe('STUDIOAPRIL');
    const name = dialog.getByTestId('coupon-name');
    await name.fill('April studio series');
    expect(await name.inputValue()).toBe('April studio series');
    expect(updates, 'opening the row never submits the form').toHaveLength(1);
    await dialog.getByTestId('coupon-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(updates).toHaveLength(2);
    const updated = ok<{ coupons: { code: string; name: string | null; active: boolean }[] }>(await owner.call('payments.coupons.list', {}), 'read back the edited name').coupons;
    expect(updated.find(c => c.code === 'STUDIOAPRIL')).toMatchObject({ name: 'April studio series', active: false });
    expect(updated.find(c => c.code === 'STUDIOMAY')).toMatchObject({ active: true });
  } finally { await page.context().close(); }
}, 120_000);
