// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('conversations-inbox-screens.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('an email thread in the inbox', () => {
  it('the newest email shows in its sandboxed frame, older ones fold to a preview that "Show email" opens, and remote images wait to be asked for', async () => {
    await check('an email thread opens its newest email and folds the older ones');
  }, T);
});

describe('replying by email from the inbox', () => {
  it("the From picker offers Default sender and Acme's ready senders, never Birch's; the email goes from the chosen sender with its Cc and Bcc, as the provider and conversations.messages.get show", async () => {
    await check('an email reply goes from the chosen sender with its Cc and Bcc');
  }, T);

  it("a sender of Birch slipped into the page's send is refused on the page, naming it; nothing is sent and the words stay", async () => {
    await check("a sender not of the Sub-account slipped into the page's send is refused");
  }, T);

  it('junk on the Cc line is refused, naming it; nothing is sent and the words stay', async () => {
    await check('junk on the Cc line is refused and nothing is sent');
  }, T);

  it('regression: a Cc typed as "Li Wei <li.wei@example.com>" copies li.wei@example.com, as a mail app takes it', async () => {
    await check('a Cc typed as "Name <address>" copies that address');
  }, T);
});

describe('picking conversations in the list', () => {
  it('ticking a row turns Select all into the bulk bar in the same place, no row moves, every action fits, and the header box shows part-checked', async () => {
    await check('picking a row turns Select all into the bulk bar and no row moves');
  }, T);

  it('the bulk bar marks read and unread, assigns to me, exports and moves to the trash the picked conversations', async () => {
    await check("the bulk bar's actions work on the picked conversations");
  }, T);
});

describe('the Filters popover', () => {
  it('Assigned to (under All) and Tag narrow the list, and a view saved with them, reopened after a reload, keeps both', async () => {
    await check('Assigned to and Tag narrow the list and a saved view keeps them');
  }, T);
});

describe('snippets', () => {
  it('the snippet menu ends with a link to Settings › Snippets ("Add a snippet", then "Manage snippets"), and the tab row\'s Snippets opens it', async () => {
    await check('the snippet menu and the tab row lead to Settings › Snippets');
  }, T);
});

describe('live chat', () => {
  it("replying on a live chat, the reply box never shows the widget's key (one widget: no From picker, only the live chat mark; more: the picker names each widget), and the reply reaches the widget", async () => {
    await check("a live chat reply's From names the widget, never its key");
  }, T);
});
