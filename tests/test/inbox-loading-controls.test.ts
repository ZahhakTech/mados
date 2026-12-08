// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { connectNumber, contact, ok, rest, stored, textIn } from './attack-conversations.ts';

let h: Harness;
let assigned: string;
let other: string;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const number = await connectNumber(h, 'Acme');
  async function incoming(firstName: string, body: string): Promise<string> {
    const sender = await contact(h, { firstName });
    expect(await textIn(h, sender.phone!, number.number, body)).toBe(200);
    const messages = await stored(h, body);
    expect(messages).toHaveLength(1);
    return messages[0]!.conversation_id;
  }
  assigned = await incoming('Ada', 'Is the workshop open?');
  other = await incoming('Bob', 'When does it start?');
}, 150_000);
afterAll(async () => { await h?.close(); });

async function holdRead(page: BrowserPage, pathname: string) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route((url) => url.pathname === pathname, async (route) => {
    started.resolve();
    await release.promise;
    await route.continue();
  });
  return { started: started.promise, release: release.resolve };
}

it('keeps the saved assignee visible as an active filter before names arrive, then names Kim', async () => {
  const staff = rest(h, 'Sam');
  const kimId = h.world.user('Kim').id;
  ok(await staff.call('conversations.assign', { id: assigned, assigneeId: kimId }), 'assign one conversation');
  const name = 'Workshop conversations assigned to Kim';
  ok(await staff.call('conversations.views.save', { name, filter: { assignee: kimId } }), 'save the assignee filter');
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  const users = await holdRead(page, '/api/users/list');
  try {
    await page.goto(browser.path('Acme', 'conversations'));
    await page.getByTestId('inbox-views').click();
    await page.getByTestId('saved-view').filter({ hasText: name }).click();
    const row = (id: string) => page.locator(`[data-testid="conversation-row"][href$="/conversations/${id}"]`);
    await row(assigned).waitFor();
    await expect.poll(() => row(other).count()).toBe(0);
    await page.getByTestId('inbox-filters').click();
    const assignee = page.locator('[aria-label^="Assigned to"]').first();
    await assignee.waitFor();
    await users.started;
    const label = await assignee.getAttribute('aria-label');
    expect(label).not.toBe('Assigned to');
    expect(label).not.toContain(kimId);
    expect(label).not.toMatch(/unassigned|anyone/i);
    users.release();
    await expect.poll(() => assignee.getAttribute('aria-label')).toContain('Kim');
    expect(await row(assigned).count()).toBe(1);
    expect(await row(other).count()).toBe(0);
  } finally {
    users.release();
    await page.context().close();
  }
});

it('waits for actual snippets before offering Add or Manage, then links to the right settings page', async () => {
  const browser = await h.browser();
  const open = () => browser.page({ as: 'Sam', subAccount: 'Acme' });
  const path = browser.path('Acme', 'conversations/' + other);
  const settings = browser.path('Acme', 'conversations/snippets');
  const staff = rest(h, 'Acme Admin');
  const initial = ok<{ snippets: { name: string }[] }>(await staff.call('conversations.snippets.list', {}), 'start with no snippets');
  expect(initial.snippets).toHaveLength(0);
  for (const caption of ['Add a snippet', 'Manage snippets']) {
    if (caption === 'Manage snippets') {
      ok(await staff.call('conversations.snippets.create', { name: 'Workshop date', body: 'Saturday morning' }), 'save a local snippet');
    }
    const page = await open();
    const snippets = await holdRead(page, '/api/conversations/snippets/list');
    try {
      await page.goto(path);
      await page.getByTestId('snippets-open').click();
      await snippets.started;
      const menu = page.getByRole('menu');
      await menu.getByRole('status').waitFor();
      expect(await menu.getByText('Manage snippets', { exact: true }).count()).toBe(0);
      expect(await menu.getByText('Add a snippet', { exact: true }).count()).toBe(0);
      snippets.release();
      const action = menu.getByRole('menuitem', { name: caption, exact: true });
      await action.waitFor();
      expect(await action.getAttribute('href')).toBe(settings);
      await action.click();
      await page.waitForURL((url) => url.pathname === settings);
    } finally {
      snippets.release();
      await page.context().close();
    }
  }
});

it('keeps the Snippets settings destination accessible if the first list request fails', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  try {
    await page.route((url) => url.pathname === '/api/conversations/snippets/list', (route) => route.fulfill({
      status: 503,
      contentType: 'application/json',
      json: { ok: false, error: { code: 'internal', message: 'The snippets could not be loaded.' } },
    }));
    await page.goto(browser.path('Acme', 'conversations/' + other));
    await page.getByTestId('snippets-open').click();
    const settings = page.getByRole('menuitem', { name: 'Snippets', exact: true });
    await settings.waitFor();
    expect(await settings.getAttribute('href')).toBe(browser.path('Acme', 'conversations/snippets'));
    expect(await page.getByRole('menuitem', { name: 'Add a snippet', exact: true }).count()).toBe(0);
  } finally {
    await page.context().close();
  }
});

for (const width of [1440, 390]) {
  it(`keeps the two inbox rows and their pick boxes still when the Contact names arrive at ${width}px`, async () => {
    const browser = await h.browser();
    const size = { width, height: width === 390 ? 844 : 960 };
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme', ...(width === 390 ? { phone: size } : {}) });
    await page.setViewportSize(size);
    const contacts = await holdRead(page, '/api/contacts/list');
    const rowOf = (id: string) => page.getByTestId('inbox-list').locator('li').filter({
      has: page.locator(`[data-testid="conversation-row"][href$="/conversations/${id}"]`),
    });
    const first = rowOf(assigned);
    const second = rowOf(other);
    async function geometry() {
      await page.evaluate('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
      const elements = [first, second, first.getByTestId('conversation-pick'), second.getByTestId('conversation-pick')];
      return Promise.all(elements.map(async (element) => {
        const box = await element.boundingBox();
        if (!box) throw new Error('Inbox row or checkbox was not visible');
        return box;
      }));
    }
    try {
      await page.goto(browser.path('Acme', 'conversations'));
      await contacts.started;
      await first.waitFor();
      await second.waitFor();
      expect(await first.getByText('Ada', { exact: true }).count()).toBe(0);
      const before = await geometry();
      contacts.release();
      await first.getByText('Ada', { exact: true }).waitFor();
      await second.getByText('Bob', { exact: true }).waitFor();
      await first.getByRole('img', { name: 'Ada', exact: true }).waitFor();
      const loaded = await geometry();
      const toolbar = page.getByTestId('inbox-pick-all').locator('..');
      const toolbarBefore = await toolbar.boundingBox();
      const box = second.getByTestId('conversation-pick');
      await box.focus();
      await page.keyboard.press('Space');
      await page.getByTestId('bulk-bar').waitFor();
      expect(await box.getAttribute('aria-checked')).toBe('true');
      expect(await page.getByTestId('inbox-pick-all').getAttribute('aria-checked')).toBe('mixed');
      const picked = await geometry();
      const toolbarAfter = await toolbar.boundingBox();
      if (!toolbarBefore || !toolbarAfter) throw new Error('Inbox selection toolbar was not visible');
      const toolbarGrowth = width === 390 ? toolbarAfter.height - toolbarBefore.height : 0;
      for (const [i, original] of before.entries()) {
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          expect(Math.abs(loaded[i]![key] - original[key]), `contact load moved element ${i}'s ${key}`).toBeLessThan(1);
          const selectedPosition = loaded[i]![key] + (key === 'y' ? toolbarGrowth : 0);
          expect(Math.abs(picked[i]![key] - selectedPosition), `selection moved element ${i}'s ${key}`).toBeLessThan(1);
        }
      }
    } finally {
      contacts.release();
      await page.context().close();
    }
  });
}

for (const [width, textSize] of [[390, 100], [320, 100], [320, 200]] as const) {
  it(`keeps all six bulk actions reachable on a ${width}px touch screen at ${textSize}% text`, async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme', phone: { width, height: 844 } });
    try {
      await page.goto(browser.path('Acme', 'conversations'));
      if (textSize !== 100) await page.addStyleTag({ content: `html { font-size: ${textSize}% !important; }` });
      const inbox = page.getByTestId('inbox-list');
      const row = inbox.locator('li').filter({ has: page.locator(`[data-testid="conversation-row"][href$="/conversations/${other}"]`) });
      await row.getByText('Bob', { exact: true }).waitFor();
      await page.evaluate('document.fonts.ready');
      const restPosition = await row.boundingBox();
      const pick = row.getByTestId('conversation-pick');
      await pick.tap();
      const bulk = inbox.getByTestId('bulk-bar');
      await bulk.waitFor();
      const selected = await row.boundingBox();
      if (!restPosition || !selected) throw new Error('The selected conversation was not laid out');
      if (width === 390 && textSize === 100) expect(Math.abs(restPosition.y - selected.y), 'the row beneath the selected toolbar').toBeLessThan(1);

      const bounds = await inbox.boundingBox();
      if (!bounds) throw new Error('The inbox was not laid out');
      const viewportOverflow = await page.evaluate<number>('document.documentElement.scrollWidth - window.innerWidth');
      expect(viewportOverflow, 'the page does not require horizontal scrolling').toBeLessThanOrEqual(1);
      const names = ['Mark as read', 'Mark as unread', 'Assign to me', 'Export', 'Move to trash', 'Clear the picks'];
      const touchAreas = [];
      for (const name of names) {
        const button = bulk.getByRole('button', { name, exact: true });
        expect(await button.isEnabled(), name).toBe(true);
        const area = await button.boundingBox();
        if (!area) throw new Error(`${name} has no visible touch target`);
        expect(area.width, name).toBeGreaterThanOrEqual(44);
        expect(area.height, name).toBeGreaterThanOrEqual(44);
        expect(area.x, name).toBeGreaterThanOrEqual(bounds.x - 1);
        expect(area.x + area.width, name).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
        expect(area.y, name).toBeGreaterThanOrEqual(0);
        expect(area.y + area.height, name).toBeLessThanOrEqual(844);
        await button.tap({ trial: true, timeout: 5000 });
        touchAreas.push(area);
      }
      for (const [index, area] of touchAreas.entries()) {
        for (const next of touchAreas.slice(index + 1)) {
          const overlapX = Math.min(area.x + area.width, next.x + next.width) - Math.max(area.x, next.x);
          const overlapY = Math.min(area.y + area.height, next.y + next.height) - Math.max(area.y, next.y);
          expect(Math.min(overlapX, overlapY), 'touch targets are separate').toBeLessThanOrEqual(1);
        }
      }
      const label = bulk.getByText('1 picked', { exact: true });
      await label.waitFor();
      const labelBounds = await label.boundingBox();
      if (!labelBounds) throw new Error('The count has no visible label');
      expect(labelBounds.x).toBeGreaterThanOrEqual(bounds.x - 1);
      expect(labelBounds.x + labelBounds.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);

      await bulk.getByRole('button', { name: 'Export', exact: true }).tap();
      await page.getByTestId('bulk-export-pdf').waitFor();
      if (width === 390) {
        const exported = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/conversations/export' && response.request().method() === 'POST');
        await page.getByTestId('bulk-export-csv').tap();
        const response = await exported;
        expect(response.status()).toBe(200);
        const answer = await response.json() as { data: { entryCount: number } };
        expect(answer.data.entryCount).toBeGreaterThan(0);
        await bulk.waitFor({ state: 'hidden' });
        await pick.tap();
      } else {
        await page.getByTestId('bulk-export-csv').waitFor();
        await page.keyboard.press('Escape');
      }
      await bulk.getByRole('button', { name: 'Clear the picks', exact: true }).tap();
      await bulk.waitFor({ state: 'hidden' });
      expect(await pick.getAttribute('aria-checked')).toBe('false');
    } finally {
      await page.context().close();
    }
  });
}
