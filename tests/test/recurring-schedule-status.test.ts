// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest, usd } from './attack-payments.ts';

const DAY = 86_400_000;
const date = (instant: number) => new Date(instant).toISOString().slice(0, 10);

interface Schedule {
  id: string;
  name: string;
  upcoming: string[];
  nextIssueOn: string | null;
  issuedInvoiceIds: string[];
}

it('keeps the next bill after the original preview and finishes a bounded plan on its last issue day', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const staff = rest(h);
    const recipient = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Mira', email: 'mira@linden.example' }), 'a billing Contact');
    const first = h.clock.now() + DAY;
    const create = async (name: string, stop: { count?: number; endsOn?: string }) =>
      ok<Schedule>(await staff.call('payments.invoices.schedules.create', {
        name, contactId: recipient.id, startsOn: date(first), timeZone: 'UTC', interval: 'week',
        lines: [{ description: 'Table linen', quantity: 1, unitAmount: usd(12) }], ...stop,
      }), 'create ' + name);
    const open = await create('Weekly linen', {});
    const one = await create('Only one collection', { count: 1 });
    const two = await create('Last collection next week', { endsOn: date(first + 7 * DAY) });
    const schedules = async () => ok<{ schedules: Schedule[] }>(await staff.call('payments.invoices.schedules.list', {}), 'read the recurring invoices').schedules;
    const by = (rows: Schedule[], id: string) => {
      const row = rows.find(s => s.id === id);
      if (!row) throw new Error('A scheduled invoice disappeared');
      return row;
    };
    expect(open.upcoming).toHaveLength(12);
    expect(one.upcoming).toEqual([date(first)]);
    expect(two.upcoming).toEqual([date(first), date(first + 7 * DAY)]);
    await h.clock.advance(DAY);
    const firstDay = await schedules();
    expect(by(firstDay, one.id).issuedInvoiceIds).toHaveLength(1);
    expect(by(firstDay, two.id).issuedInvoiceIds).toHaveLength(1);

    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    await page.clock.setFixedTime(new Date(h.clock.now()));
    await page.goto(browser.path('Acme', 'payments?type=recurring'));
    const status = (screen: typeof page, name: string) => screen.getByTestId('recurring-row').filter({ hasText: name }).getByTestId('recurring-status');
    await status(page, one.name).waitFor();
    expect(await status(page, one.name).innerText()).toBe('Finished');
    expect(await status(page, two.name).innerText()).toBe('Running');
    expect(by(firstDay, one.id).nextIssueOn).toBeNull();
    expect(by(firstDay, two.id).nextIssueOn).toBe(date(first + 7 * DAY));
    for (let week = 0; week < 12; week++) await h.clock.advance(7 * DAY);

    const later = await schedules();
    const active = by(later, open.id);
    expect(active.issuedInvoiceIds).toHaveLength(13);
    expect(new Set(active.issuedInvoiceIds).size).toBe(13);
    expect(active.upcoming).toEqual(open.upcoming);
    expect(active.nextIssueOn).toBe(date(first + 13 * 7 * DAY));
    expect(by(later, two.id).issuedInvoiceIds).toHaveLength(2);
    expect(by(later, two.id).nextIssueOn).toBeNull();
    const laterPage = await browser.page({ as: OWNER, subAccount: 'Acme' });
    await laterPage.clock.setFixedTime(new Date(h.clock.now()));
    await laterPage.goto(browser.path('Acme', 'payments?type=recurring'));
    await status(laterPage, open.name).waitFor();
    expect(await status(laterPage, open.name).innerText()).toBe('Running');
    expect(await status(laterPage, two.name).innerText()).toBe('Finished');
  } finally {
    await h.close();
  }
}, 180_000);

it('keeps a due but unissued final bill running and can render an older list response', async () => {
  const h = await boot({ template: await acceptanceTemplate() });
  try {
    const staff = rest(h);
    const recipient = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Leon', email: 'leon@linden.example' }), 'a billing Contact');
    const due = date(h.clock.now() + DAY);
    const schedule = ok<Schedule>(await staff.call('payments.invoices.schedules.create', {
      name: 'Final linen delivery', contactId: recipient.id, startsOn: due, interval: 'month', timeZone: 'UTC', count: 1,
      lines: [{ description: 'Linen', quantity: 1, unitAmount: usd(8) }],
    }), 'one scheduled delivery');
    expect(schedule.nextIssueOn).toBe(due);
    const updated = ok<Schedule>(await staff.call('payments.invoices.schedules.update', { id: schedule.id, name: 'Linen for the new office' }), 'rename the delivery');
    expect(updated.nextIssueOn).toBe(due);
    expect(updated.upcoming).toEqual([due]);
    await h.clock.advance(DAY);
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    await page.clock.setFixedTime(new Date(h.clock.now()));
    await page.route('**/api/payments/invoices/schedules/list*', async route => {
      const real = await route.fetch();
      const body = await real.json() as { data: { schedules: { nextIssueOn?: string | null }[] } };
      for (const row of body.data.schedules) delete row.nextIssueOn;
      await route.fulfill({ response: real, json: body });
    });
    const returned = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/payments/invoices/schedules/list'));
    await page.goto(browser.path('Acme', 'payments?type=recurring'));
    const result = await (await returned).json() as { data: { schedules: Schedule[] } };
    const older = result.data.schedules.find(s => s.id === schedule.id);
    expect(older).toBeDefined();
    expect(older).not.toHaveProperty('nextIssueOn');
    expect(older?.issuedInvoiceIds).toEqual([]);
    const row = page.getByTestId('recurring-row').filter({ hasText: updated.name });
    await row.getByTestId('recurring-status').waitFor();
    expect(await row.getByTestId('recurring-status').innerText()).toBe('Running');
  } finally {
    await h.close();
  }
}, 120_000);
