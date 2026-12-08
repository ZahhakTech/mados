// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { closing, opened, PHONES, TAP, textThread, WAIT, type Client } from './attack-phone-web.ts';

let h: Harness;
let browser: HarnessBrowser;
let person: Client;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  person = (await textThread(h)).client;
}, 600_000);
afterAll(async () => { await h?.close(); });

async function header(page: BrowserPage) {
  const name = page.getByTestId('record-name').filter({ visible: true });
  expect(await name.innerText()).toContain(person.name);
  for (const id of ['record-back', 'contact-message', 'record-menu']) {
    const action = page.getByTestId(id).filter({ visible: true });
    expect(await action.count(), id).toBe(1);
    const box = await action.boundingBox();
    expect(box, id).not.toBeNull();
    if (box) {
      expect(box.x, id).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, id).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
      expect(box.y, id).toBeGreaterThanOrEqual(-1);
      expect(box.y + box.height, id).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
    }
  }
}

for (const size of PHONES) {
  describe(`${size.width}px touch phone`, () => {
    it("keeps the Contact's header, selected sections and unsent drafts when switching between Details, Conversation and Activity", async () => {
      const { page, coarse } = await opened(browser, `contacts/${person.id}`, { size, theme: 'light', as: 'Acme Owner' });
      try {
        const sections = page.getByRole('group', { name: 'Contact sections', exact: true });
        const section = (name: string) => sections.getByRole('button', { name, exact: true });
        await sections.waitFor({ timeout: WAIT });
        expect(coarse).toBe(true);
        expect(await section('Details').getAttribute('aria-pressed')).toBe('true');
        await header(page);
        const dnd = page.getByTestId('detail-tab-dnd').filter({ visible: true });
        await dnd.tap();
        expect(await dnd.getAttribute('aria-selected')).toBe('true');
        await section('Conversation').tap();
        await header(page);
        expect(await dnd.count()).toBe(0);
        const body = page.getByTestId('composer-body').filter({ visible: true });
        await body.waitFor({ timeout: WAIT });
        const composer = await body.boundingBox();
        if (!composer) throw new Error('Conversation opened without a visible reply box.');
        expect(composer.y + composer.height, 'reply field before any scroll').toBeLessThanOrEqual(size.height + 1);
        const call = await page.getByTestId('contact-conversation-call').filter({ visible: true }).boundingBox();
        expect(call?.width, 'Call tap width').toBeGreaterThanOrEqual(TAP);
        expect(call?.height, 'Call tap height').toBeGreaterThanOrEqual(TAP);
        await body.fill('Drafting a follow-up for the next appointment.');
        await section('Activity').tap();
        await header(page);
        expect(await body.count()).toBe(0);
        const notes = page.getByTestId('contact-tab-notes').filter({ visible: true });
        await notes.tap();
        const note = page.getByTestId('note-input').filter({ visible: true });
        await note.fill('Unsaved notes for this conversation.');
        await section('Conversation').tap();
        expect(await body.inputValue()).toBe('Drafting a follow-up for the next appointment.');
        await section('Details').tap();
        expect(await dnd.getAttribute('aria-selected')).toBe('true');
        await section('Activity').tap();
        expect(await notes.getAttribute('aria-pressed')).toBe('true');
        expect(await note.inputValue()).toBe('Unsaved notes for this conversation.');
        expect(await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth + 1')).toBe(true);
        const actions = page.getByTestId('record-menu').filter({ visible: true });
        await actions.tap();
        await page.getByRole('menu').waitFor({ timeout: WAIT });
        await page.keyboard.press('Escape');
        expect(new URL(page.url()).pathname).toContain(`/contacts/${person.id}`);
      } finally { await closing(page); }
    }, 90_000);
  });
}

it('keeps the three Contact sections together on a desktop display', async () => {
  const { page, coarse } = await opened(browser, `contacts/${person.id}`, { desktop: true, theme: 'light', as: 'Acme Owner' });
  try {
    await page.getByTestId('composer-body').first().waitFor({ timeout: WAIT });
    expect(coarse).toBe(false);
    expect(await page.getByRole('group', { name: 'Contact sections', exact: true }).isVisible()).toBe(false);
    for (const id of ['record-name', 'detail-tab-fields', 'contact-conversation', 'contact-tab-activity']) expect(await page.getByTestId(id).filter({ visible: true }).count(), id).toBe(1);
  } finally { await closing(page); }
}, 90_000);
