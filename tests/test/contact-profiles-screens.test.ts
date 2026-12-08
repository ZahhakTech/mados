// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Route } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE, later } from './attack-bulk-send.ts';
import { OWNER, connectPage, fresh, ok, rest, stored } from './attack-conversations.ts';

let h: Harness;
const accounts = { facebook: '', instagram: '' };
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  accounts.facebook = (await connectPage(h, 'Acme', 'facebook', fresh('Acme Furniture'))).page;
  accounts.instagram = (await connectPage(h, 'Acme', 'instagram', fresh('acme.furniture'))).page;
  h.fakes.facebook.picturesAt('https://platform-lookaside.fbsbx.com');
  h.fakes.instagram.picturesAt('https://scontent.cdninstagram.com');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WAIT = 20_000;
const T = 240_000;
const PIXEL = { contentType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };
const person = (): string => `${10 ** 15 + Math.floor(Math.random() * 9 * 10 ** 15)}`;

async function writes(network: 'facebook' | 'instagram', from: string, name: string, picture = true): Promise<{ conversationId: string; contactId: string }> {
  const body = fresh('Hello, is the oak table in stock?');
  expect((await h.fakes[network].receive({ account: accounts[network], from, body, name, ...(picture ? { picture: PIXEL } : {}) })).status).toBe(200);
  const [row] = await stored(h, body);
  if (!row) throw new Error('the message was not kept');
  await h.engine?.settle();
  await later(h, MINUTE);
  await h.engine?.settle();
  return { conversationId: row.conversation_id, contactId: row.contact_id };
}

async function opened(conversationId: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  const hosts: Record<string, 'facebook' | 'instagram'> = { 'platform-lookaside.fbsbx.com': 'facebook', 'scontent.cdninstagram.com': 'instagram' };
  for (const [host, network] of Object.entries(hosts)) {
    await page.route(`https://${host}/**`, (route: Route) => {
      const shown = h.fakes[network].picture(new URL(route.request().url()).pathname.split('/').pop() ?? '');
      return shown ? route.fulfill({ status: 200, body: shown.bytes, contentType: shown.contentType }) : route.fulfill({ status: 404 });
    });
  }
  await page.goto(browser.path('Acme', `conversations/${conversationId}`));
  return page;
}

const visible = (page: BrowserPage, testId: string, ms = WAIT) => page.getByTestId(testId).first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const textOf = async (page: BrowserPage, testId: string) => (await page.getByTestId(testId).first().innerText()).replace(/\s+/g, ' ').trim();

describe("the person's profile beside the thread", () => {
  it("an Instagram person: their photo, name, verified mark, @username opening their profile in a new tab, followers and 'Follows you'; the header shows the @username", async () => {
    const from = person();
    h.fakes.instagram.showProfile(accounts.instagram, from, { username: 'grace.hopper', followerCount: 1234, verified: true, followsBusiness: true, businessFollows: false });
    const { conversationId } = await writes('instagram', from, 'Grace Hopper');
    const page = await opened(conversationId);
    try {
      expect(await visible(page, 'social-profile')).toBe(true);
      const link = page.getByTestId('contact-panel').getByTestId('social-profile-username');
      await link.waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId('social-profile').locator('[data-slot="avatar-photo"]').waitFor({ state: 'attached', timeout: WAIT });
      const shown = {
        name: await textOf(page, 'social-profile-name'),
        username: (await link.innerText()).trim(),
        href: await link.getAttribute('href'),
        target: await link.getAttribute('target'),
        rel: (await link.getAttribute('rel'))?.split(' ').sort(),
        verified: await page.getByTestId('social-profile-verified').count(),
        facts: await textOf(page, 'social-profile-facts'),
        source: await textOf(page, 'social-profile-source'),
        header: await textOf(page, 'thread-profile-handle'),
        photo: ((await page.getByTestId('social-profile').locator('[data-slot="avatar-photo"]').getAttribute('src')) ?? '') !== '',
      };
      expect(shown).toEqual({
        name: 'Grace Hopper',
        username: '@grace.hopper',
        href: 'https://www.instagram.com/grace.hopper/',
        target: '_blank',
        rel: ['noopener', 'noreferrer'],
        verified: 1,
        facts: '1,234 followers · Follows you',
        source: 'Instagram',
        header: '@grace.hopper',
        photo: true,
      });
    } finally {
      await page.context().close().catch(() => undefined);
    }
  }, T);

  it("a Messenger person: their photo, name and 'Messenger', with no profile link, which Messenger never gives; a person the network refuses shows the name the Contact holds and where they are, and no error", async () => {
    const messenger = await writes('facebook', person(), 'Ada Lovelace');
    const page = await opened(messenger.conversationId);
    try {
      expect(await visible(page, 'social-profile')).toBe(true);
      await page.getByTestId('social-profile').locator('[data-slot="avatar-photo"]').waitFor({ state: 'attached', timeout: WAIT });
      expect({
        name: await textOf(page, 'social-profile-name'),
        source: await textOf(page, 'social-profile-source'),
        links: await page.getByTestId('social-profile').locator('a').count(),
        header: await page.getByTestId('thread-profile-handle').count(),
      }).toEqual({ name: 'Ada Lovelace', source: 'Messenger', links: 0, header: 0 });
    } finally {
      await page.context().close().catch(() => undefined);
    }
    const from = person();
    h.fakes.instagram.showProfile(accounts.instagram, from, 'refused');
    const refused = await writes('instagram', from, 'Rosa Diaz', false);
    const held = ok<{ firstName: string | null; lastName: string | null }>(await rest(h, OWNER, 'Acme').call('contacts.get', { id: refused.contactId }), 'reading the Contact');
    const other = await opened(refused.conversationId);
    try {
      expect(await visible(other, 'social-profile')).toBe(true);
      await other.locator('[data-testid="social-profile"][data-found="false"]').waitFor({ state: 'visible', timeout: WAIT });
      expect({
        name: await textOf(other, 'social-profile-name'),
        source: await textOf(other, 'social-profile-source'),
        links: await other.getByTestId('social-profile').locator('a').count(),
        errors: await other.getByTestId('contact-panel').getByRole('alert').count(),
        held: { firstName: held.firstName, lastName: held.lastName },
      }).toEqual({ name: 'Instagram user', source: 'Instagram', links: 0, errors: 0, held: { firstName: null, lastName: null } });
    } finally {
      await other.context().close().catch(() => undefined);
    }
  }, T);
});

describe("the network's picture of the person", () => {
  it('is their avatar and no file entry in the thread; a file someone added to the Contact still shows there', async () => {
    const { conversationId, contactId } = await writes('facebook', person(), 'Grace Lee');
    const contact = ok<{ photoFileId: string | null }>(await rest(h, OWNER, 'Acme').call('contacts.get', { id: contactId }), 'reading the Contact');
    expect(contact.photoFileId).not.toBeNull();
    ok(await rest(h, OWNER, 'Acme').call('records.files.upload', { recordId: contactId, name: 'price-list.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') }), 'adding a file to the Contact');
    const page = await opened(conversationId);
    try {
      await page.locator('[data-testid="thread-activity"][data-type="document"]').first().waitFor({ state: 'visible', timeout: WAIT });
      const documents = await page.locator('[data-testid="thread-activity"][data-type="document"]').allInnerTexts();
      expect({ files: documents.map((d) => d.split('·')[0]?.trim()), photo: await page.getByTestId('thread-header').locator('[data-slot="avatar-photo"]').count() }).toEqual({ files: ['price-list.pdf'], photo: 1 });
    } finally {
      await page.context().close().catch(() => undefined);
    }
  }, T);
});
