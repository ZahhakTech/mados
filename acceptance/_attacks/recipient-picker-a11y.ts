// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { USER, done, draft, key, manual, note, rest } from '../_support/workflows.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN } from '../_support/steps.ts';

type Locator = ReturnType<BrowserPage['getByTestId']>;

const WAIT = 20_000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function within(ms: number, test: () => Promise<boolean>): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > end) return false;
    await pause(100);
  }
}

async function at(h: Harness, where: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(browser.path('Acme', where));
  return page;
}

const activeId = async (page: BrowserPage): Promise<string | null> => (await page.evaluate('document.activeElement ? document.activeElement.id || document.activeElement.tagName : null')) as string | null;

async function read(page: BrowserPage, button: Locator): Promise<{ focus: string | null; role: string | null; name: string | null; haspopup: string | null; expanded: string | null }> {
  return {
    focus: await activeId(page),
    role: await button.getAttribute('role'),
    name: await button.getAttribute('aria-label'),
    haspopup: await button.getAttribute('aria-haspopup'),
    expanded: await button.getAttribute('aria-expanded'),
  };
}

async function popup(page: BrowserPage, button: Locator): Promise<{ shown: boolean; holdsFocus: boolean }> {
  const id = await button.getAttribute('aria-controls');
  if (id === null) return { shown: false, holdsFocus: false };
  const shown = await page.locator(`[id="${id}"]`).isVisible().catch(() => false);
  const holdsFocus = (await page.evaluate(`(() => { const c = document.getElementById(${JSON.stringify(id)}); return !!c && c.contains(document.activeElement); })()`)) as boolean;
  return { shown, holdsFocus };
}

async function closing(page: BrowserPage | undefined): Promise<void> {
  await page?.context().close().catch(() => undefined);
}

const checks: AttackChecks = {
  async 'New message from the inbox'({ h }) {
    let page: BrowserPage | undefined;
    try {
      page = await at(h, 'conversations');
      await page.getByTestId('new-message-open').click({ timeout: WAIT });
      const dialog = page.getByTestId('new-message');
      await dialog.waitFor({ state: 'visible', timeout: WAIT });
      const to = page.locator('#new-message-to');
      await within(5_000, async () => (await activeId(page as BrowserPage)) === 'new-message-to');
      const start = await read(page, to);
      const byRole = await dialog.getByRole('combobox', { name: 'To', exact: true }).count();
      await page.keyboard.press('ArrowDown');
      await within(5_000, async () => (await to.getAttribute('aria-expanded')) === 'true');
      const opened = { ...(await read(page, to)), popup: await popup(page, to) };
      await page.keyboard.press('Escape');
      await within(5_000, async () => (await to.getAttribute('aria-expanded')) === 'false');
      await pause(300);
      const firstEscape = { ...(await read(page, to)), dialogOpen: await dialog.isVisible() };
      await page.keyboard.press('Escape');
      const secondEscape = { dialogClosed: await within(5_000, async () => !(await dialog.isVisible())) };
      return { start, byRole, opened, firstEscape, secondEscape };
    } finally {
      await closing(page);
    }
  },

  async 'New message for a Contact'({ h, expect }) {
    const name = { firstName: 'Bea', lastName: `Okonjo ${key('n')}` };
    const bea = await done(expect, rest(h, USER), C.ContactCreate, { ...name, email: `bea.${key('e')}@example.com` }, 'adding Bea');
    let page: BrowserPage | undefined;
    try {
      page = await at(h, `conversations?to=${bea.id}`);
      const dialog = page.getByTestId('new-message');
      await dialog.waitFor({ state: 'visible', timeout: WAIT });
      const to = page.locator('#new-message-to');
      const full = `${name.firstName} ${name.lastName}`;
      await within(10_000, async () => (await to.getAttribute('aria-label')) === `To: ${full}`);
      await within(5_000, async () => (await activeId(page as BrowserPage)) === 'new-message-to');
      return { full, read: await read(page, to), byRole: await dialog.getByRole('combobox', { name: `To: ${full}`, exact: true }).count() };
    } finally {
      await closing(page);
    }
  },

  async 'the inbox Tag filter'({ h, expect }) {
    const tag = `recall-${key('t')}`;
    expect.done(await rest(h, ADMIN).call('tags.create', { name: tag }), `Acme's Admin making the tag ${tag}`);
    let page: BrowserPage | undefined;
    try {
      page = await at(h, 'conversations');
      await page.getByTestId('inbox-filters').click({ timeout: WAIT });
      const box = page.getByTestId('filter-tag');
      await box.waitFor({ state: 'visible', timeout: WAIT });
      const picker = box.locator('[data-slot="combobox-trigger"]');
      const before = { read: await read(page, picker), byRole: await box.getByRole('combobox', { name: 'Tag', exact: true }).count() };
      await picker.focus();
      await page.keyboard.press('ArrowDown');
      const opens = await within(5_000, async () => (await picker.getAttribute('aria-expanded')) === 'true');
      if (!opens) await picker.click({ timeout: WAIT });
      await page.getByRole('combobox').last().fill(tag);
      await page.getByRole('option', { name: tag }).first().click({ timeout: WAIT });
      await within(5_000, async () => (await picker.getAttribute('aria-label')) === `Tag: ${tag}`);
      const after = { name: await picker.getAttribute('aria-label'), byRole: await box.getByRole('combobox', { name: `Tag: ${tag}`, exact: true }).count() };
      return { tag, before, opens, after };
    } finally {
      await closing(page);
    }
  },

  async 'the workflow Test panel Contact picker'({ h, expect }) {
    const made = await draft(h, expect, `New patient welcome ${key('w')}`, manual([note('Welcomed to Bayside Dental')]));
    let page: BrowserPage | undefined;
    try {
      page = await at(h, `automation/workflows/${made.id}`);
      await page.getByTestId('workflow-editor').waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId('open-test').click({ timeout: WAIT });
      const panel = page.getByTestId('test-panel');
      await panel.waitFor({ state: 'visible', timeout: WAIT });
      const picker = panel.locator('[data-slot="combobox-trigger"]').first();
      const before = { read: await read(page, picker), byRole: await panel.getByRole('combobox', { name: 'Contacts to test with', exact: true }).count() };
      await picker.focus();
      await page.keyboard.press('ArrowDown');
      const opens = await within(5_000, async () => (await picker.getAttribute('aria-expanded')) === 'true');
      return { before, opens, popup: await popup(page, picker) };
    } finally {
      await closing(page);
    }
  },
};

export default checks;
