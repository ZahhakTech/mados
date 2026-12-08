// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { roomCalendar } from './attack-calendars.ts';
import { closing, ok, opened, PHONES, rest, TAP, WAIT, type Locator } from './attack-phone-web.ts';

const pipeline = 'North coast commercial customers awaiting renewal';
const stages = ['Enquiry', 'Consultation', 'Proposal', 'Renewal'];
const saved = 'Renewals due this week';
let h: Harness;
let browser: HarnessBrowser;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  browser = await h.browser();
  const owner = rest(h, 'Acme Owner');
  ok(await owner.call('pipelines.create', { name: pipeline, stages: stages.map((name) => ({ name })) }), 'making the sales pipeline');
  ok(await owner.call('records.smart-lists.save', { name: saved, kind: 'task' }), 'saving a task list');
  await roomCalendar(h);
}, 600_000);

afterAll(async () => { await h?.close(); });

async function bounds(control: Locator) {
  const box = await control.boundingBox({ timeout: WAIT });
  if (!box || box.width < 1 || box.height < 1) throw new Error('The requested control has no visible bounds.');
  return box;
}

async function sameRow(controls: Locator[]): Promise<boolean> {
  const boxes = await Promise.all(controls.map(bounds));
  return Math.max(...boxes.map((b) => b.y)) < Math.min(...boxes.map((b) => b.y + b.height));
}

async function documentFits(page: BrowserPage): Promise<boolean> {
  return page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth + 1');
}

async function fullTapArea(page: BrowserPage, control: Locator): Promise<boolean> {
  const box = await bounds(control);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  return page.evaluate<boolean>(`(() => {
    const x = Math.floor(${x}), y = Math.floor(${y}), target = ${TAP};
    const button = document.elementFromPoint(x, y)?.closest('button');
    if (!button) return false;
    function span(dx, dy) {
      let pixels = 1;
      for (const sign of [-1, 1]) {
        for (let d = 1; d < target; d++) {
          if (!button.contains(document.elementFromPoint(x + sign*d*dx, y + sign*d*dy))) break;
          pixels++;
        }
      }
      return pixels;
    }
    return span(1,0) >= target && span(0,1) >= target;
  })()`);
}

for (const size of PHONES) {
  describe(`${size.width}px touch phone`, () => {
    it('keeps calendar navigation and booking within two rows, with full tap areas for the date arrows', async () => {
      const { page, coarse } = await opened(browser, 'calendars', { size, theme: 'light', as: 'Acme Owner' });
      try {
        await page.getByTestId('calendar-grid').waitFor({ timeout: WAIT });
        expect(coarse).toBe(true);
        const today = page.getByTestId('calendar-today');
        const range = page.getByTestId('calendar-range');
        const previous = page.getByRole('button', { name: 'Previous', exact: true });
        const next = page.getByRole('button', { name: 'Next', exact: true });
        const manage = page.getByTestId('manage-view-toggle');
        const book = page.getByTestId('book-appointment');
        expect(await sameRow([today, previous, range, next]), 'Today and the displayed date range').toBe(true);
        expect(await sameRow([...['day', 'week', 'month'].map((view) => page.getByTestId(`view-${view}`)), manage, book]), 'views and actions').toBe(true);
        expect(await Promise.all([previous, next].map((arrow) => fullTapArea(page, arrow))), '44px date arrow tap areas').toEqual([true, true]);
        const original = await range.innerText();
        await next.tap();
        await expect.poll(() => range.innerText()).not.toBe(original);
        await previous.tap();
        await expect.poll(() => range.innerText()).toBe(original);
        await manage.tap();
        expect(await manage.getAttribute('aria-expanded')).toBe('true');
        await manage.tap();
        await book.tap();
        await page.getByTestId('book-dialog').waitFor({ timeout: WAIT });
        expect(await documentFits(page)).toBe(true);
      } finally { await closing(page); }
    }, 90_000);

    it('puts the selected task view and New Task together and lets a user open saved and built-in views', async () => {
      const { page, coarse } = await opened(browser, 'tasks', { size, theme: 'light', as: 'Acme Owner' });
      try {
        const add = page.getByTestId('add-task-button');
        await add.waitFor({ timeout: WAIT });
        expect(coarse).toBe(true);
        const view = page.getByRole('button', { name: /my tasks.*smart lists/i });
        await view.waitFor({ timeout: 5_000 });
        expect(await sameRow([view, add]), 'selected task view and the create action').toBe(true);
        expect(await documentFits(page)).toBe(true);
        await view.tap();
        const menu = page.getByRole('menu');
        for (const name of ['My Tasks', 'All Tasks', 'Overdue', 'Done', saved]) await menu.getByText(name, { exact: true }).waitFor({ timeout: WAIT });
        await menu.getByText(saved, { exact: true }).tap();
        const selected = page.getByRole('button', { name: new RegExp(saved, 'i') });
        await selected.tap();
        await menu.getByText('Overdue', { exact: true }).tap();
        await page.getByRole('button', { name: /overdue.*smart lists/i }).waitFor({ timeout: WAIT });
        await add.tap();
        await page.getByRole('dialog').waitFor({ timeout: WAIT });
      } finally { await closing(page); }
    }, 90_000);

    it('shows the pipeline stages early, keeps board commands reachable, and scrolls stages inside the board', async () => {
      const { page, coarse } = await opened(browser, 'opportunities', { size, theme: 'light', as: 'Acme Owner' });
      try {
        const board = page.getByTestId('board');
        await board.waitFor({ timeout: WAIT });
        expect(coarse).toBe(true);
        expect(await page.getByTestId('pipeline-select').innerText()).toContain(pipeline);
        const b = await bounds(board);
        const work = await bounds(page.getByTestId('opportunities-board'));
        expect(b.y - work.y, 'toolbar height before the first stage').toBeLessThanOrEqual(325);
        expect(await documentFits(page)).toBe(true);
        const tools = page.getByRole('button', { name: 'Board tools', exact: true });
        await tools.tap();
        for (const id of ['filter-button', 'sort-button', 'card-fields-button']) expect(await page.getByTestId(id).isVisible()).toBe(true);
        const search = page.getByRole('searchbox');
        await search.fill('renewal');
        await page.getByTestId('card-fields-button').tap();
        await page.getByRole('dialog').waitFor({ timeout: WAIT });
        await page.keyboard.press('Escape');
        await tools.tap();
        const last = board.getByRole('region', { name: 'Renewal', exact: true });
        await last.scrollIntoViewIfNeeded();
        const lastBounds = await bounds(last);
        expect(lastBounds.x + lastBounds.width / 2, 'centre of the last stage').toBeLessThan(size.width);
        expect(await page.evaluate<number>(`document.querySelector('[data-testid="board"]').scrollLeft`)).toBeGreaterThan(0);
        expect(await documentFits(page)).toBe(true);
      } finally { await closing(page); }
    }, 90_000);
  });
}
