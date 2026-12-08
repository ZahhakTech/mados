// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';

let h: Harness;
let projectId: string;
const required = 'Which item needs repair?';
const optional = 'Best time to call?';

beforeAll(async () => {
  h = await boot({ engine: true, template: await acceptanceTemplate() });
  const staff = rest(h, OWNER, 'Acme');
  const form = ok<{ id: string }>(await staff.call('sites.forms.create', {
    name: 'Maple repair request', fields: [
      { key: 'item', label: required, type: 'text', required: true },
      { key: 'call', label: optional, type: 'text' },
    ],
  }), 'save two questions');
  projectId = ok<{ projectId: string }>(await staff.call('sites.forms.get', { id: form.id }), 'find the saved form project').projectId;
}, 180_000);
afterAll(async () => { await h?.close(); });

it.each([320, 390, 768])('shows the complete question and keeps edit and reorder controls usable at %i pixels', async width => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme', ...(width < 768 ? { phone: { width, height: 844 } } : {}) });
  try {
    if (width === 768) await page.setViewportSize({ width, height: 900 });
    await page.goto(browser.path('Acme', 'sites/' + projectId + '?view=fields&type=form'));
    const list = page.getByTestId('field-list');
    await list.waitFor();
    const row = list.getByTestId('field-row').filter({ has: page.getByText(required, { exact: true }) });
    const names = () => list.getByTestId('field-toggle').locator('span.truncate').allTextContents();
    expect(await names()).toEqual([required, optional]);
    const toggle = row.getByTestId('field-toggle');
    const label = toggle.getByText(required, { exact: true });
    const box = await label.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.width).toBeGreaterThan(0);
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width + 1);
    const clipped = await label.evaluate(element => {
      const text = element as unknown as { scrollWidth: number; clientWidth: number };
      return text.clientWidth === 0 || text.scrollWidth > text.clientWidth + 1;
    });
    expect(clipped).toBe(false);
    await toggle.click();
    expect(await row.getByTestId('field-label').inputValue()).toBe(required);
    await toggle.click();
    await row.getByRole('button', { name: 'Move ' + required + ' down' }).click();
    await expect.poll(() => list.getByTestId('field-row').last().getByTestId('field-toggle').innerText()).toContain(required);
    expect(await names()).toEqual([optional, required]);
    await row.getByRole('button', { name: 'Move ' + required + ' up' }).click();
    expect(await list.getByTestId('field-row').first().getByTestId('field-toggle').innerText()).toContain(required);
  } finally {
    await page.context().close();
  }
}, 90_000);
